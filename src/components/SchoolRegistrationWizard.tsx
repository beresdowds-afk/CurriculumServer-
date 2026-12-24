import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ApplicationTemplateRecord,
  ProvisioningWorkflowStepRecord,
  SchoolProvisioningOperationResponse,
  SchoolProvisioningConfirmation,
  SchoolProvisioningRequest
} from '../../packages/shared-types/src/apiContracts';
import { unifiedApiClient } from '../services/unifiedApiClient';
import { INITIAL_REGISTERED_APPLICATIONS, INITIAL_REGISTERED_FEATURES } from '../data/applicationRegistryData';
import {
  AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE,
  buildApplicationInstanceConfiguration,
  type DeploymentArchitecture
} from '../data/applicationInstanceConfiguration';
import { composeSchoolApplicationProvisioning } from '../data/provisioningCompositionEngine';
import {
  CAMPUS_LOGISTICS_CHILD_CAPABILITIES,
  CANONICAL_FEATURE_SUITES
} from '../data/canonicalSchoolFeatureCatalog';
import type {
  CampusLogisticsCapabilityId,
  CanonicalSchoolFeatureId,
  CanonicalFeatureSuiteId
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import {
  MESSAGING_GATEWAY_FEATURE_TEMPLATE,
  defaultMessagingGatewaySettings,
  validateMessagingGatewaySettings,
  type MessagingGatewayAuthPolicy,
  type MessagingGatewayChannel,
  type MessagingGatewayTemplateSettings
} from '../data/messagingGatewayFeatureTemplate';
import {
  getSevenFeatureTemplate,
  validateSevenFeatureConfiguration
} from '../data/sevenFeatureTemplates';
import {
  DEFERRED_INDIVIDUAL_KYC_DISCLOSURE,
  type AuthorityEvidenceType,
  type InstitutionalGovernanceClassification,
  type InstitutionalRepresentativeRole,
  type LegalEntityClassification,
  type NigerianCacCompanyType
} from '../../packages/shared-types/src/institutionalVerification';
import type {
  PublicCommercialCatalog,
  PublicPlanSelectionPayload
} from '../../packages/shared-types/src/commercialBillingArchitecture';
import {
  commercialBillingClient,
  CommercialApiError,
  type CustomerCommercialPaymentStatus,
  type ValidatedPublicPlanSelection
} from '../services/commercialBillingClient';
import { CfipreProvisioningAssistant } from './CfipreProvisioningAssistant';

interface SchoolRegistrationWizardProps {
  isOpen: boolean;
  onClose: () => void;
  initialPlanSelection?: PublicPlanSelectionPayload | null;
  initialCustomerToken?: string | null;
  initialCustomerEmail?: string;
}

interface CustomerSubmissionSummary {
  applicationId: string;
  requestReference: string;
  institutionName: string;
  activationStatus: string;
  governanceStatus: string;
  humanApprovalRequired: boolean;
  commercialCatalogStatus: string;
  validatedPlanServiceId: string | null;
  validatedPriceBookVersionCode: string | null;
  idempotentReplay: boolean;
  submittedAt: string;
  nextSteps: string[];
}

const COUNTRY_DEFAULTS: Record<string, { timeZone: string; currency: string; language: string }> = {
  Nigeria: { timeZone: 'Africa/Lagos', currency: 'NGN', language: 'en' },
  'United States': { timeZone: 'America/New_York', currency: 'USD', language: 'en' },
  'United Kingdom': { timeZone: 'Europe/London', currency: 'GBP', language: 'en' },
  India: { timeZone: 'Asia/Kolkata', currency: 'INR', language: 'en' },
  Kenya: { timeZone: 'Africa/Nairobi', currency: 'KES', language: 'en' },
  Ghana: { timeZone: 'Africa/Accra', currency: 'GHS', language: 'en' },
  Canada: { timeZone: 'America/Toronto', currency: 'CAD', language: 'en' },
  Australia: { timeZone: 'Australia/Sydney', currency: 'AUD', language: 'en' }
};

function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

function getErrorDetails(error: unknown): {
  message: string;
  provisioning?: SchoolProvisioningConfirmation;
  operation?: SchoolProvisioningOperationResponse;
} {
  const candidate = error as {
    error?: string;
    details?: SchoolProvisioningConfirmation | SchoolProvisioningOperationResponse;
  };
  const details = candidate?.details;
  const isOperation = Boolean(details && 'status' in details && 'attemptCount' in details);
  return {
    message: candidate?.error || 'School registration could not be completed.',
    ...(isOperation
      ? {
          operation: details as SchoolProvisioningOperationResponse,
          provisioning: (details as SchoolProvisioningOperationResponse).provisioning
        }
      : { provisioning: details as SchoolProvisioningConfirmation | undefined })
  };
}

export const SchoolRegistrationWizard: React.FC<SchoolRegistrationWizardProps> = ({
  isOpen,
  onClose,
  initialPlanSelection,
  initialCustomerToken = null,
  initialCustomerEmail = ''
}) => {
  const [wizardMode, setWizardMode] = useState<'guided_form' | 'ai_advisor'>('guided_form');
  const [step, setStep] = useState(1);
  const [school, setSchool] = useState({
    name: '',
    displayName: '',
    shortName: '',
    slug: '',
    schoolType: 'primary',
    country: 'Nigeria',
    stateProvince: '',
    city: '',
    physicalAddress: '',
    officialContactEmail: '',
    telephone: '',
    website: '',
    motto: '',
    principalName: '',
    principalEmail: '',
    principalPhone: '',
    ictAdministratorName: '',
    ictAdministratorEmail: '',
    ictAdministratorPhone: '',
    logoUrl: '',
    primaryBrandColor: '#1d4ed8',
    accentBrandColor: '#0f766e',
    preferredSilDisplayName: ''
  });
  const [slugEdited, setSlugEdited] = useState(false);
  const [configuration, setConfiguration] = useState({
    timeZone: COUNTRY_DEFAULTS.Nigeria.timeZone,
    currency: COUNTRY_DEFAULTS.Nigeria.currency,
    language: COUNTRY_DEFAULTS.Nigeria.language,
    academicSession: `${new Date().getFullYear()}-${new Date().getFullYear() + 1}`,
    academicTermStructure: [{ name: 'Term 1' }],
    educationLevels: ['Primary'],
    gradingConfiguration: {}
  });
  const [administrator, setAdministrator] = useState({ fullName: '', email: '' });
  const [applicationId, setApplicationId] = useState('app_curriculum_flow');
  const [deploymentArchitecture, setDeploymentArchitecture] = useState<DeploymentArchitecture>('shared_database');
  const [selectedSuites, setSelectedSuites] = useState<CanonicalFeatureSuiteId[]>(['administration']);
  const [optionalSuiteFeatures, setOptionalSuiteFeatures] = useState<CanonicalSchoolFeatureId[]>([]);
  const [campusLogisticsCapabilities, setCampusLogisticsCapabilities] = useState<CampusLogisticsCapabilityId[]>([]);
  const [selectedFeatures, setSelectedFeatures] = useState(['feat_school_administration_identity']);
  const [commercialModel, setCommercialModel] = useState<'monthly' | 'annual' | 'lease_to_own'>(() =>
    initialPlanSelection?.billingCycle === 'monthly'
      ? 'monthly'
      : initialPlanSelection?.billingCycle === 'lease_to_own'
        ? 'lease_to_own'
        : 'annual'
  );
  const [planReference, setPlanReference] = useState(
    initialPlanSelection?.serviceId || 'school-standard'
  );
  const [priceReference, setPriceReference] = useState(
    initialPlanSelection?.versionCode || ''
  );
  const [priceBookVersionId, setPriceBookVersionId] = useState<string>(
    initialPlanSelection?.priceBookVersionId || ''
  );
  const [agreedAmount, setAgreedAmount] = useState(
    initialPlanSelection?.quotedAmountNgn !== undefined && initialPlanSelection?.quotedAmountNgn !== null
      ? String(Math.round(initialPlanSelection.quotedAmountNgn * 100))
      : ''
  );
  const [publishedCatalog, setPublishedCatalog] = useState<PublicCommercialCatalog | null>(null);
  const [validatedQuote, setValidatedQuote] = useState<ValidatedPublicPlanSelection | null>(null);
  const [priceVersionChangedNotice, setPriceVersionChangedNotice] = useState<string | null>(null);
  const [requestedSubdomain, setRequestedSubdomain] = useState('');
  const [requestedCustomDomain, setRequestedCustomDomain] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<SchoolProvisioningConfirmation | null>(null);
  const [operation, setOperation] = useState<SchoolProvisioningOperationResponse | null>(null);
  const [workflowSteps, setWorkflowSteps] = useState<ProvisioningWorkflowStepRecord[]>([]);
  const [customerSavePanelOpen, setCustomerSavePanelOpen] = useState(false);
  const [customerEmail, setCustomerEmail] = useState(initialCustomerEmail);
  const [customerPassword, setCustomerPassword] = useState('');
  const [customerFullName, setCustomerFullName] = useState('');
  const [customerToken, setCustomerToken] = useState<string>(initialCustomerToken || '');
  const [savedApplicationId, setSavedApplicationId] = useState<string>('');
  const [customerStatusNotice, setCustomerStatusNotice] = useState<string>('');
  const [customerSubmission, setCustomerSubmission] = useState<CustomerSubmissionSummary | null>(null);
  const [customerEntitlementId, setCustomerEntitlementId] = useState<string>('');
  const [approvedIiapeProfile, setApprovedIiapeProfile] = useState<{ id: string; version: number } | null>(null);
  const [proposalBillingPeriod, setProposalBillingPeriod] = useState<'annual' | 'monthly' | 'lease_to_own'>('annual');
  const [customerPaymentStatus, setCustomerPaymentStatus] = useState<CustomerCommercialPaymentStatus | null>(null);
  const [selectedPaymentProvider, setSelectedPaymentProvider] = useState<'paystack' | 'flutterwave'>('paystack');
  const [paymentCheckoutUrl, setPaymentCheckoutUrl] = useState<string>('');
  const [paymentReferenceInput, setPaymentReferenceInput] = useState<string>('');
  const [commercialActionBusy, setCommercialActionBusy] = useState<boolean>(false);
  const [commercialActionNotice, setCommercialActionNotice] = useState<string>('');
  const [templates, setTemplates] = useState<ApplicationTemplateRecord[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState('school-standard');
  // Institutional Legal Verification, Educational Authorization & Deferred Individual KYC
  const [governanceClassification, setGovernanceClassification] =
    useState<InstitutionalGovernanceClassification>('corporate_governance');
  const [entityClassification, setEntityClassification] =
    useState<LegalEntityClassification>('incorporated_company');
  const [legalEntityName, setLegalEntityName] = useState('');
  const [cacCompanyType, setCacCompanyType] = useState<NigerianCacCompanyType>('RC');
  const [registrationNumber, setRegistrationNumber] = useState('');
  const [legalEvidenceRef, setLegalEvidenceRef] = useState('');
  const [eduIssuingAuthority, setEduIssuingAuthority] = useState('State Ministry of Education');
  const [eduCertificateType, setEduCertificateType] = useState('School Operating Approval Certificate');
  const [eduCertificateNumber, setEduCertificateNumber] = useState('');
  const [eduSchoolNameOnCert, setEduSchoolNameOnCert] = useState('');
  const [eduEvidenceRef, setEduEvidenceRef] = useState('');
  const [representativeRole, setRepresentativeRole] =
    useState<InstitutionalRepresentativeRole>('principal');
  const [authorityEvidenceType, setAuthorityEvidenceType] =
    useState<AuthorityEvidenceType>('appointment_letter');
  const [authorityEvidenceRef, setAuthorityEvidenceRef] = useState('');
  const [initialKycChoice, setInitialKycChoice] = useState<'verify_now' | 'verify_later'>('verify_later');
  const [messagingSettings, setMessagingSettings] = useState<MessagingGatewayTemplateSettings>(() =>
    defaultMessagingGatewaySettings()
  );
  const [centralAiGatewaySelected, setCentralAiGatewaySelected] = useState(false);
  const [questionBankAiEnabled, setQuestionBankAiEnabled] = useState(false);
  const [questionBankCbtEnabled, setQuestionBankCbtEnabled] = useState(false);
  const [lessonPlanAiDraftingEnabled, setLessonPlanAiDraftingEnabled] = useState(false);
  const [analyticsCsvExportEnabled, setAnalyticsCsvExportEnabled] = useState(true);
  const [idempotencyKey, setIdempotencyKey] = useState(newIdempotencyKey);
  const planReferenceRef = useRef(planReference);
  useEffect(() => {
    planReferenceRef.current = planReference;
  }, [planReference]);

  useEffect(() => {
    if (!isOpen || typeof window === 'undefined') return;
    // Detect payment checkout redirect reference strictly for server-side verification lookup.
    // NEVER trust redirect query parameters such as status=success or paid=true.
    const params = new URLSearchParams(window.location.search);
    const returnedRef = (params.get('reference') || params.get('trxref') || '').trim();
    const returnedEntitlementId = (params.get('entitlement_id') || params.get('entitlementId') || '').trim();
    const returnedProvider = (params.get('provider') || '').trim().toLowerCase();
    if (returnedProvider === 'paystack' || returnedProvider === 'flutterwave') {
      setSelectedPaymentProvider(returnedProvider);
    }
    if (returnedEntitlementId && !customerEntitlementId) {
      setCustomerEntitlementId(returnedEntitlementId);
    }
    if (returnedRef) {
      setPaymentReferenceInput(returnedRef);
      setCommercialActionNotice(
        `Returned from payment checkout with reference ${returnedRef}. Browser redirect parameters are never trusted as proof of settlement — trigger independent server verification to confirm payment.`
      );
    }
  }, [isOpen, customerEntitlementId]);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    commercialBillingClient
      .getActiveCatalog()
      .then(({ catalog }) => {
        if (!active) return;
        setPublishedCatalog(catalog);
        if (catalog.available && catalog.priceBookVersionId && catalog.versionCode) {
          if (initialPlanSelection) {
            setPlanReference(initialPlanSelection.serviceId);
            setPriceReference(initialPlanSelection.versionCode);
            setPriceBookVersionId(initialPlanSelection.priceBookVersionId);
            setCommercialModel(
              initialPlanSelection.billingCycle === 'monthly'
                ? 'monthly'
                : initialPlanSelection.billingCycle === 'lease_to_own'
                  ? 'lease_to_own'
                  : 'annual'
            );
          } else if (planReferenceRef.current === 'school-standard' && catalog.publicPlans.length > 0) {
            const preferred = catalog.publicPlans.find(p => p.isPopular) || catalog.publicPlans[0];
            setPlanReference(preferred.serviceId);
            setPriceReference(catalog.versionCode);
            setPriceBookVersionId(catalog.priceBookVersionId);
            if (!preferred.isCustomQuote && preferred.pricing.yearlyNgn !== null) {
              setAgreedAmount(String(Math.round(preferred.pricing.yearlyNgn * 100)));
            }
          }
        }
      })
      .catch(() => {
        // Keep registration available in quotation mode if pricing catalog is unpublished
      });
    return () => {
      active = false;
    };
  }, [isOpen, initialPlanSelection]);

  useEffect(() => {
    if (!isOpen || !priceBookVersionId || !planReference.startsWith('PLAN_')) return;
    let active = true;
    const billingCycle =
      commercialModel === 'annual'
        ? 'yearly'
        : commercialModel === 'lease_to_own'
          ? 'lease_to_own'
          : 'monthly';
    commercialBillingClient
      .validatePublicPlanSelection({
        serviceId: planReference,
        billingCycle,
        expectedPriceBookVersionId: priceBookVersionId
      })
      .then(validated => {
        if (!active) return;
        setValidatedQuote(validated);
        setPriceVersionChangedNotice(null);
        setPriceReference(validated.versionCode);
        if (validated.authoritativeAmountNgn !== null) {
          setAgreedAmount(String(Math.round(validated.authoritativeAmountNgn * 100)));
        } else {
          setAgreedAmount('');
        }
      })
      .catch(err => {
        if (!active) return;
        setValidatedQuote(null);
        if (err instanceof CommercialApiError && err.code === 'PRICE_BOOK_VERSION_CHANGED') {
          setPriceVersionChangedNotice(
            `Published commercial pricing was updated to ${err.currentVersionCode || 'a newer version'}. Re-confirm the latest published pricing before completing registration.`
          );
        }
      });
    return () => {
      active = false;
    };
  }, [isOpen, planReference, commercialModel, priceBookVersionId]);

  useEffect(() => {
    if (!isOpen || !unifiedApiClient.isAuthenticated('control_plane')) return;
    unifiedApiClient.getApplicationTemplates({ provisionable: true })
      .then(list => {
        setTemplates(list);
        if (list.length > 0) {
          setSelectedTemplateId(prev => (list.some(t => t.templateId === prev) ? prev : list[0].templateId));
        }
      })
      .catch(() => {});

    const operationId = new URLSearchParams(window.location.search).get('provisioning_operation');
    if (!operationId) return;
    setStep(5);
    setIsSubmitting(true);
    Promise.all([
      unifiedApiClient.getSchoolProvisioningOperation(operationId),
      unifiedApiClient.getProvisioningWorkflowSteps(operationId).catch(() => [] as ProvisioningWorkflowStepRecord[])
    ])
      .then(([record, steps]) => {
        setOperation(record);
        setResult(record.provisioning || null);
        setWorkflowSteps(steps);
      })
      .catch(error => setError(getErrorDetails(error).message))
      .finally(() => setIsSubmitting(false));
  }, [isOpen]);

  const activeTemplate = templates.find(t => t.templateId === selectedTemplateId);
  const resolvedTemplateId = activeTemplate?.templateId || AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId;
  const resolvedTemplateVersion = activeTemplate?.templateVersion || AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion;

  const effectiveOptionalSuiteFeatures = useMemo(
    () =>
      optionalSuiteFeatures.filter(fid => {
        if (fid === 'cf_hr') return selectedSuites.includes('administration');
        if (fid === 'secure_cbt') return selectedSuites.includes('assessment');
        return true;
      }),
    [optionalSuiteFeatures, selectedSuites]
  );

  const effectiveLogisticsCapabilities = useMemo(
    () => (selectedSuites.includes('logistics_support') ? campusLogisticsCapabilities : []),
    [campusLogisticsCapabilities, selectedSuites]
  );

  const suiteCompositionPreview = useMemo(
    () =>
      composeSchoolApplicationProvisioning({
        applicationId: 'app_curriculum_flow',
        compositionModel: selectedSuites.length > 0 ? 'application_plus_suites' : 'application_only',
        selectedSuites,
        optionalSuiteFeatures: effectiveOptionalSuiteFeatures,
        campusLogisticsCapabilities: effectiveLogisticsCapabilities,
        deploymentArchitecture,
        templateId: resolvedTemplateId,
        templateVersion: resolvedTemplateVersion
      }),
    [
      selectedSuites,
      effectiveOptionalSuiteFeatures,
      effectiveLogisticsCapabilities,
      deploymentArchitecture,
      resolvedTemplateId,
      resolvedTemplateVersion
    ]
  );

  if (!isOpen) return null;

  const updateSchool = (key: keyof typeof school, value: string) => {
    setSchool(previous => ({
      ...previous,
      [key]: value,
      ...(key === 'name' && !slugEdited
        ? {
            shortName: value.trim().split(/\s+/).slice(0, 3).join(' '),
            slug: value.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
              .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 63)
          }
        : {})
    }));
    if (key === 'country') {
      const defaults = COUNTRY_DEFAULTS[value] || { timeZone: 'UTC', currency: 'USD', language: 'en' };
      setConfiguration(previous => ({ ...previous, ...defaults }));
    }
  };
  const messagingEnabled = selectedFeatures.includes(MESSAGING_GATEWAY_FEATURE_TEMPLATE.featureId);
  const aiAdvisorEnabled = selectedFeatures.includes('ai_curriculum_advisor');
  const questionBankEnabled = selectedFeatures.includes('feat_question_bank');
  const lessonPlanningEnabled = selectedFeatures.includes('feat_lesson_planning_approval');
  const teacherDeliveryEnabled = selectedFeatures.includes('feat_teacher_delivery_tracking');
  const academicAnalyticsEnabled = selectedFeatures.includes('feat_academic_analytics');
  const centralAiGatewayRequired =
    aiAdvisorEnabled ||
    (questionBankEnabled && questionBankAiEnabled) ||
    (lessonPlanningEnabled && lessonPlanAiDraftingEnabled);
  const centralAiGatewayActive = centralAiGatewayRequired || centralAiGatewaySelected;

  const messagingSettingsValidation = messagingEnabled
    ? validateMessagingGatewaySettings(messagingSettings)
    : { valid: true, errors: [] as string[] };

  const updateMessagingSettings = (patch: Partial<MessagingGatewayTemplateSettings>) => {
    setMessagingSettings(previous => {
      const next: MessagingGatewayTemplateSettings = { ...previous, ...patch };
      const channels = new Set<MessagingGatewayChannel>(['email']);
      if (next.smsEnabled) channels.add('sms');
      if (next.whatsappEnabled) channels.add('whatsapp');
      const permittedChannels = Array.from(channels);
      const preferredChannel = permittedChannels.includes(next.preferredChannel)
        ? next.preferredChannel
        : (next.smsEnabled ? 'sms' : next.whatsappEnabled ? 'whatsapp' : 'email');
      return {
        ...next,
        permittedChannels,
        preferredChannel
      };
    });
  };

  let builtApplicationConfiguration: SchoolProvisioningRequest['applicationConfiguration'] | undefined;
  let configurationBuildError = '';
  const selectedSharedServices: string[] = [];
  if (messagingEnabled) selectedSharedServices.push(MESSAGING_GATEWAY_FEATURE_TEMPLATE.centralServiceId);
  if (centralAiGatewayActive) selectedSharedServices.push('central_ai_gateway');

  const sevenFeatureConfigEntries: Record<string, { templateId: string; templateVersion: string; settings: Record<string, unknown> }> = {};
  for (const fid of selectedFeatures) {
    const sevenTpl = getSevenFeatureTemplate(fid);
    if (!sevenTpl || sevenTpl.featureId === 'central_ai_gateway') continue;
    const settings: Record<string, unknown> = { ...(sevenTpl.defaultSettings as Record<string, unknown>) };
    if (fid === 'feat_question_bank') {
      settings.enableAiQuestionGeneration = questionBankAiEnabled;
      settings.enableCbtIntegration = questionBankCbtEnabled;
    } else if (fid === 'feat_lesson_planning_approval') {
      settings.enableAiDrafting = lessonPlanAiDraftingEnabled;
    } else if (fid === 'feat_academic_analytics') {
      settings.enableCsvExport = analyticsCsvExportEnabled;
    }
    const validation = validateSevenFeatureConfiguration(fid, settings);
    if (!validation.valid) {
      configurationBuildError = `${fid}: ${validation.errors.join(' ')}`;
    } else {
      sevenFeatureConfigEntries[fid] = {
        templateId: sevenTpl.templateId,
        templateVersion: sevenTpl.templateVersion,
        settings: (validation.settings as Record<string, unknown> | undefined) ?? settings
      };
    }
  }

  const shouldBuildConfig =
    messagingEnabled ||
    centralAiGatewayActive ||
    Object.keys(sevenFeatureConfigEntries).length > 0;

  if (shouldBuildConfig && !configurationBuildError) {
    if (messagingEnabled && !messagingSettingsValidation.valid) {
      configurationBuildError = messagingSettingsValidation.errors.join(' ');
    } else {
      try {
        const featureConfigurations: Record<string, { templateId: string; templateVersion: string; settings: Record<string, unknown> }> = {
          ...sevenFeatureConfigEntries
        };
        if (messagingEnabled) {
          featureConfigurations[MESSAGING_GATEWAY_FEATURE_TEMPLATE.featureId] = {
            templateId: MESSAGING_GATEWAY_FEATURE_TEMPLATE.templateId,
            templateVersion: MESSAGING_GATEWAY_FEATURE_TEMPLATE.templateVersion,
            settings: { ...(messagingSettingsValidation.settings ?? messagingSettings) }
          };
        }
        builtApplicationConfiguration = buildApplicationInstanceConfiguration({
          applicationId,
          templateId: resolvedTemplateId,
          templateVersion: resolvedTemplateVersion,
          enabledCapabilities: selectedFeatures,
          centralServiceDependencies: [...new Set(selectedSharedServices)],
          deploymentArchitecture,
          featureConfigurations
        });
      } catch (err) {
        configurationBuildError = err instanceof Error ? err.message : 'Feature configuration is invalid.';
      }
    }
  }

  const payload: SchoolProvisioningRequest = {
    school,
    configuration,
    administrator,
    applicationId,
    architecture: deploymentArchitecture,
    templateId: resolvedTemplateId,
    templateVersion: resolvedTemplateVersion,
    enabledFeatures: selectedFeatures,
    ...(selectedSuites.length > 0 ? { selectedSuites } : {}),
    ...(effectiveOptionalSuiteFeatures.length > 0 ? { optionalSuiteFeatures: effectiveOptionalSuiteFeatures } : {}),
    ...(effectiveLogisticsCapabilities.length > 0 ? { campusLogisticsCapabilities: effectiveLogisticsCapabilities } : {}),
    ...(builtApplicationConfiguration ? { applicationConfiguration: builtApplicationConfiguration } : {}),
    commercial: {
      commercialModel,
      planReference,
      priceReference,
      ...(priceBookVersionId ? { priceBookVersionId } : {}),
      ...(planReference.startsWith('PLAN_') ? { serviceId: planReference } : {}),
      currency: configuration.currency,
      billingInterval: commercialModel === 'monthly' ? 'month' :
        commercialModel === 'annual' ? 'year' : 'lease',
      ...(agreedAmount && Number.isSafeInteger(Number(agreedAmount))
        ? { agreedAmountMinor: Number(agreedAmount) }
        : {})
    },
    deployment: { requestedSubdomain, requestedCustomDomain },
    institutionalVerification: {
      jurisdictionCode: school.country === 'Nigeria' ? 'NG' : school.country.slice(0, 2).toUpperCase(),
      entityClassification,
      governanceClassification,
      legalEntityName: legalEntityName.trim() || school.name.trim(),
      registryAuthority:
        entityClassification === 'government_institution' ||
        entityClassification === 'public_educational_authority'
          ? 'Government Establishment Authority'
          : school.country === 'Nigeria'
            ? 'Corporate Affairs Commission (CAC)'
            : 'National Corporate Registry',
      ...(registrationNumber.trim() ? { registrationNumber: registrationNumber.trim() } : {}),
      ...(school.country === 'Nigeria' &&
      entityClassification !== 'government_institution' &&
      entityClassification !== 'public_educational_authority'
        ? { cacCompanyType }
        : {}),
      ...(legalEvidenceRef.trim() ? { legalEvidenceDocumentRef: legalEvidenceRef.trim() } : {}),
      educationalIssuingAuthority: eduIssuingAuthority.trim(),
      educationalCertificateType: eduCertificateType.trim(),
      educationalCertificateNumber: eduCertificateNumber.trim(),
      schoolNameOnEducationalCertificate: eduSchoolNameOnCert.trim() || school.name.trim(),
      ...(eduEvidenceRef.trim() ? { educationalEvidenceDocumentRef: eduEvidenceRef.trim() } : {}),
      representativeRole,
      authorityEvidenceType,
      ...(authorityEvidenceRef.trim() ? { authorityEvidenceRef: authorityEvidenceRef.trim() } : {}),
      initialKycChoice
    }
  };

  const isControlPlaneAdmin = unifiedApiClient.isAuthenticated('control_plane');

  const submitRegistration = async () => {
    setIsSubmitting(true);
    setError('');
    try {
      if (isControlPlaneAdmin) {
        // Privileged Platform Administrator direct provisioning flow inside Control Plane
        const confirmation = await unifiedApiClient.provisionSchool(payload, idempotencyKey);
        setResult(confirmation);
        setStep(5);
        const url = new URL(window.location.href);
        url.searchParams.set('provisioning_operation', confirmation.operationId);
        window.history.replaceState(null, '', url);
        setIdempotencyKey(newIdempotencyKey());
        try {
          const [op, steps] = await Promise.all([
            unifiedApiClient.getSchoolProvisioningOperation(confirmation.operationId),
            unifiedApiClient.getProvisioningWorkflowSteps(confirmation.operationId).catch(() => [] as ProvisioningWorkflowStepRecord[])
          ]);
          setOperation(op);
          setWorkflowSteps(steps);
        } catch {
          setError('School state was saved, but status refresh is temporarily unavailable.');
        }
        return;
      }

      // Public Customer Self-Service flow: strictly uses Central IAM customer token
      // and creates a durable provisioning request queued for mandatory Platform Admin human approval.
      if (!customerToken) {
        setError('Sign in or create your Central IAM Institutional Customer account below to submit your school registration request.');
        return;
      }

      if (publishedCatalog?.available && publishedCatalog.publicPlans.length > 0) {
        const matchedPlan = publishedCatalog.publicPlans.find(p => p.serviceId === planReference);
        if (!matchedPlan) {
          setError('Please return to Step 3 and select an active plan from the published commercial catalog.');
          return;
        }
      }

      const resp = await fetch('/api/v1/customer/onboarding/applications/submit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${customerToken}`,
          'Idempotency-Key': idempotencyKey
        },
        body: JSON.stringify({
          applicationId: savedApplicationId || undefined,
          idempotencyKey,
          institutionName: school.name || school.displayName,
          institutionSlug: school.slug || undefined,
          schoolType: school.schoolType,
          country: school.country,
          stateProvince: school.stateProvince || null,
          city: school.city || null,
          officialEmail: school.officialContactEmail || customerEmail,
          officialPhone: school.telephone || null,
          representativeName: administrator.fullName || school.principalName || customerFullName || 'Institutional Representative',
          representativeEmail: administrator.email || school.principalEmail || customerEmail,
          representativeRole,
          applicationFamily: applicationId === 'app_curriculum_server' ? 'app_curriculum_server' : 'app_curriculum_flow',
          selectedFeatures,
          architecturePreferences: {
            deploymentArchitecture,
            databaseProvider: suiteCompositionPreview.databaseArchitecture.provider,
            templateId: resolvedTemplateId,
            templateVersion: resolvedTemplateVersion,
            selectedSuites,
            optionalSuiteFeatures: effectiveOptionalSuiteFeatures,
            campusLogisticsCapabilities: effectiveLogisticsCapabilities,
            compositionHash: suiteCompositionPreview.compositionHash,
            requestedSubdomain,
            requestedCustomDomain,
            preferredSilDisplayName: school.preferredSilDisplayName || undefined
          },
          commercialSelection: {
            commercialModel,
            planServiceId: publishedCatalog?.available ? planReference : null,
            priceBookVersionId: publishedCatalog?.available ? priceBookVersionId || publishedCatalog.priceBookVersionId : null,
            priceBookVersionCode: publishedCatalog?.available ? publishedCatalog.versionCode : null,
            currency: configuration.currency
          },
          draftPayload: {
            school,
            configuration,
            administrator,
            selectedSuites,
            optionalSuiteFeatures: effectiveOptionalSuiteFeatures,
            campusLogisticsCapabilities: effectiveLogisticsCapabilities,
            deploymentArchitecture,
            institutionalVerification: payload.institutionalVerification,
            deployment: payload.deployment
          }
        })
      });

      const json = await resp.json().catch(() => null);
      if (!resp.ok || !json?.success || !json?.data?.application) {
        setError(json?.error || 'Could not submit your school provisioning request.');
        return;
      }

      const submitted = json.data;
      setSavedApplicationId(submitted.application.id);
      setCustomerSubmission({
        applicationId: submitted.application.id,
        requestReference: submitted.requestReference,
        institutionName: submitted.application.institutionName,
        activationStatus: submitted.application.activationStatus,
        governanceStatus: submitted.governanceStatus,
        humanApprovalRequired: Boolean(submitted.humanApprovalRequired),
        commercialCatalogStatus: submitted.commercialCatalogStatus,
        validatedPlanServiceId: submitted.validatedPlanServiceId ?? null,
        validatedPriceBookVersionCode: submitted.validatedPriceBookVersionCode ?? null,
        idempotentReplay: Boolean(submitted.idempotentReplay),
        submittedAt: submitted.submittedAt,
        nextSteps: Array.isArray(submitted.nextSteps) ? submitted.nextSteps : []
      });
      setStep(5);
      setIdempotencyKey(newIdempotencyKey());
    } catch (requestError) {
      const details = getErrorDetails(requestError);
      setError(details.message);
      if (details.operation) {
        setOperation(details.operation);
        const url = new URL(window.location.href);
        url.searchParams.set('provisioning_operation', details.operation.operationId);
        window.history.replaceState(null, '', url);
      }
      if (details.provisioning) {
        setResult(details.provisioning);
        const url = new URL(window.location.href);
        url.searchParams.set('provisioning_operation', details.provisioning.operationId);
        window.history.replaceState(null, '', url);
        setStep(5);
      } else if (details.operation) {
        setStep(5);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const refreshCustomerSubmission = async () => {
    if (!customerSubmission?.applicationId || !customerToken) return;
    setIsSubmitting(true);
    setError('');
    try {
      const resp = await fetch(`/api/v1/customer/onboarding/applications/${encodeURIComponent(customerSubmission.applicationId)}`, {
        headers: { Authorization: `Bearer ${customerToken}` }
      });
      const json = await resp.json().catch(() => null);
      if (!resp.ok || !json?.success || !json?.data) {
        setError(json?.error || 'Could not refresh application status.');
        return;
      }
      setCustomerSubmission(prev =>
        prev
          ? {
              ...prev,
              activationStatus: json.data.activationStatus || prev.activationStatus,
              governanceStatus: String(json.data.draftPayload?.governanceStatus || prev.governanceStatus)
            }
          : prev
      );
      if (typeof json.data.iiapeProfileId === 'string' && json.data.iiapeProfileId) {
        setApprovedIiapeProfile({
          id: json.data.iiapeProfileId,
          version: Number(json.data.iiapeProfileVersion || 1)
        });
      }
      if (typeof json.data.commercialEntitlementId === 'string' && json.data.commercialEntitlementId) {
        setCustomerEntitlementId(json.data.commercialEntitlementId);
        try {
          const payStatus = await commercialBillingClient.getCustomerCommercialEntitlementStatus(
            customerToken,
            json.data.commercialEntitlementId
          );
          setCustomerPaymentStatus(payStatus);
          if (payStatus.paymentReference && !paymentReferenceInput) {
            setPaymentReferenceInput(payStatus.paymentReference);
          }
        } catch {
          // Commercial status fetch is non-fatal if entitlement is not yet issued
        }
      }
    } catch {
      setError('Unable to refresh your school registration request status.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCreateCommercialProposal = async () => {
    if (!customerToken || !customerSubmission?.applicationId || !approvedIiapeProfile) return;
    setCommercialActionBusy(true);
    setCommercialActionNotice('');
    try {
      // Strictly omit client-computed financial amounts; server derives authoritative pricing from published Price Book.
      const created = await commercialBillingClient.createCustomerCommercialProposal(customerToken, {
        onboardingApplicationId: customerSubmission.applicationId,
        iiapeProfileId: approvedIiapeProfile.id,
        iiapeProfileVersion: approvedIiapeProfile.version,
        serviceId: planReference.startsWith('PLAN_') ? planReference : undefined,
        expectedPriceBookVersionId: priceBookVersionId || undefined,
        currency: configuration.currency || 'NGN',
        billingPeriod: proposalBillingPeriod
      });
      const createdId = typeof created.id === 'string' ? created.id : '';
      if (createdId) {
        setCustomerEntitlementId(createdId);
        const payStatus = await commercialBillingClient.getCustomerCommercialEntitlementStatus(
          customerToken,
          createdId
        );
        setCustomerPaymentStatus(payStatus);
        setCommercialActionNotice(
          'Authoritative commercial proposal generated from the published Price Book. Review and explicitly accept the agreement to issue your invoice.'
        );
      }
    } catch (err) {
      setCommercialActionNotice(
        err instanceof Error ? err.message : 'Unable to generate authoritative commercial proposal.'
      );
    } finally {
      setCommercialActionBusy(false);
    }
  };

  const handleAcceptCommercialAgreement = async () => {
    if (!customerToken || !customerEntitlementId) return;
    setCommercialActionBusy(true);
    setCommercialActionNotice('');
    try {
      await commercialBillingClient.acceptCustomerCommercialAgreement(customerToken, customerEntitlementId, {
        expectedSnapshotHash: customerPaymentStatus?.commercialSnapshotHash ?? undefined
      });
      const updated = await commercialBillingClient.getCustomerCommercialEntitlementStatus(
        customerToken,
        customerEntitlementId
      );
      setCustomerPaymentStatus(updated);
      setCommercialActionNotice(
        `Commercial agreement accepted. Authoritative invoice ${updated.invoiceReference || 'issued'} is unpaid pending verified payment settlement.`
      );
    } catch (err) {
      setCommercialActionNotice(err instanceof Error ? err.message : 'Unable to accept commercial agreement.');
    } finally {
      setCommercialActionBusy(false);
    }
  };

  const handleInitializeCommercialPayment = async () => {
    if (!customerToken || !customerEntitlementId) return;
    setCommercialActionBusy(true);
    setCommercialActionNotice('');
    try {
      const initKey = `wiz-pay-${customerEntitlementId.slice(0, 12)}-${selectedPaymentProvider}-${Date.now()}`;
      const initialized = await commercialBillingClient.initializeCustomerEntitlementPayment(
        customerToken,
        customerEntitlementId,
        {
          provider: selectedPaymentProvider,
          idempotencyKey: initKey,
          callbackUrl: `${window.location.origin}/onboarding/payment-return`
        }
      );
      setPaymentCheckoutUrl(initialized.authorizationUrl || '');
      const txRef = typeof initialized.transaction?.reference === 'string' ? initialized.transaction.reference : '';
      if (txRef) setPaymentReferenceInput(txRef);
      const updated = await commercialBillingClient.getCustomerCommercialEntitlementStatus(
        customerToken,
        customerEntitlementId
      );
      setCustomerPaymentStatus(updated);
      setCommercialActionNotice(
        'Payment initialized with provider. Settlement remains pending until independent server-side verification completes.'
      );
    } catch (err) {
      setCommercialActionNotice(
        err instanceof Error ? err.message : 'Unable to initialize payment with provider.'
      );
    } finally {
      setCommercialActionBusy(false);
    }
  };

  const handleVerifyCommercialPayment = async () => {
    if (!customerToken || !customerEntitlementId || !paymentReferenceInput.trim()) return;
    setCommercialActionBusy(true);
    setCommercialActionNotice('');
    try {
      await commercialBillingClient.verifyCustomerEntitlementPayment(customerToken, customerEntitlementId, {
        provider: selectedPaymentProvider,
        paymentReference: paymentReferenceInput.trim(),
        expectedInvoiceReference: customerPaymentStatus?.invoiceReference ?? undefined
      });
      const updated = await commercialBillingClient.getCustomerCommercialEntitlementStatus(
        customerToken,
        customerEntitlementId
      );
      setCustomerPaymentStatus(updated);
      setCommercialActionNotice(
        updated.settlementStatus === 'verified'
          ? 'Payment settlement verified independently by the server. Commercial entitlement is active.'
          : `Server-verified settlement status: ${updated.settlementStatus}.`
      );
    } catch (err) {
      setCommercialActionNotice(
        err instanceof Error ? err.message : 'Server-side payment verification did not confirm settlement.'
      );
    } finally {
      setCommercialActionBusy(false);
    }
  };

  const refreshProvisioning = async () => {
    const operationId = operation?.operationId || result?.operationId;
    if (!operationId) return;
    setIsSubmitting(true);
    setError('');
    try {
      const [refreshed, steps] = await Promise.all([
        unifiedApiClient.getSchoolProvisioningOperation(operationId),
        unifiedApiClient.getProvisioningWorkflowSteps(operationId).catch(() => [] as ProvisioningWorkflowStepRecord[])
      ]);
      setOperation(refreshed);
      setResult(refreshed.provisioning || null);
      setWorkflowSteps(steps);
    } catch (requestError) {
      setError(getErrorDetails(requestError).message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const retryProvisioning = async () => {
    const operationId = operation?.operationId || result?.operationId;
    if (!operationId) return;
    setIsSubmitting(true);
    setError('');
    try {
      const refreshed = await unifiedApiClient.retrySchoolProvisioning(operationId);
      setOperation(refreshed);
      setResult(refreshed.provisioning || null);
      const steps = await unifiedApiClient.getProvisioningWorkflowSteps(operationId).catch(() => [] as ProvisioningWorkflowStepRecord[]);
      setWorkflowSteps(steps);
    } catch (requestError) {
      const details = getErrorDetails(requestError);
      setError(details.message);
      if (details.operation) setOperation(details.operation);
      if (details.provisioning) setResult(details.provisioning);
    } finally {
      setIsSubmitting(false);
    }
  };

  const Field = ({ label, value, onChange, type = 'text', required = true }: {
    label: string;
    value: string;
    onChange: (value: string) => void;
    type?: string;
    required?: boolean;
  }) => (
    <label className="block text-sm text-slate-300">
      <span className="mb-1.5 block">{label}</span>
      <input
        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-white outline-none focus:border-purple-400"
        type={type}
        value={value}
        onChange={event => onChange(event.target.value)}
        required={required}
        maxLength={type === 'email' ? 254 : undefined}
      />
    </label>
  );

  const handleCustomerAuth = async (mode: 'login' | 'register') => {
    setCustomerStatusNotice('');
    try {
      const endpoint = mode === 'register' ? '/api/v1/customer/auth/register' : '/api/v1/customer/auth/login';
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          mode === 'register'
            ? { email: customerEmail, password: customerPassword, fullName: customerFullName || school.principalName || 'Institutional Representative' }
            : { email: customerEmail, password: customerPassword }
        )
      });
      const json = await resp.json();
      if (!resp.ok || !json?.success) {
        setCustomerStatusNotice(json?.error || 'Customer sign-in failed.');
        return;
      }
      const resolvedToken = json.data?.accessToken || json.data?.token || '';
      if (!resolvedToken) {
        setCustomerStatusNotice('Customer authentication response did not include a valid session token.');
        return;
      }
      setCustomerToken(resolvedToken);
      setCustomerPassword('');
      setCustomerStatusNotice(`Signed in as ${json.data.customer.email}. You can now save, resume, or submit your school registration request.`);
    } catch {
      setCustomerStatusNotice('Unable to reach Central IAM customer authentication service.');
    }
  };

  const handleSaveOnboardingDraft = async () => {
    if (!customerToken) {
      setCustomerStatusNotice('Sign in to your Central IAM customer account first to save your progress.');
      return;
    }
    try {
      const resp = await fetch('/api/v1/customer/onboarding/applications', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${customerToken}`
        },
        body: JSON.stringify({
          applicationId: savedApplicationId || undefined,
          institutionName: school.name || 'Draft Institution',
          institutionSlug: school.slug || undefined,
          schoolType: school.schoolType,
          country: school.country,
          stateProvince: school.stateProvince || null,
          city: school.city || null,
          officialEmail: school.officialContactEmail || customerEmail,
          officialPhone: school.telephone || null,
          representativeName: school.principalName || customerFullName || 'Representative',
          representativeEmail: school.principalEmail || customerEmail,
          applicationFamily: applicationId === 'app_curriculum_server' ? 'app_curriculum_server' : 'app_curriculum_flow',
          selectedFeatures,
          currentStep: step,
          draftPayload: { school, configuration, administrator, commercialModel, planReference, priceReference }
        })
      });
      const json = await resp.json();
      if (!resp.ok || !json?.success) {
        setCustomerStatusNotice(json?.error || 'Could not save onboarding draft.');
        return;
      }
      setSavedApplicationId(json.data.id);
      setCustomerStatusNotice(`Onboarding draft saved (${json.data.id.slice(0, 8)}) at Step ${step}.`);
    } catch {
      setCustomerStatusNotice('Unable to save onboarding draft.');
    }
  };

  const handleResumeLatestDraft = async () => {
    if (!customerToken) {
      setCustomerStatusNotice('Sign in to your Central IAM customer account first to resume saved applications.');
      return;
    }
    try {
      const resp = await fetch('/api/v1/customer/onboarding/applications', {
        headers: { Authorization: `Bearer ${customerToken}` }
      });
      const json = await resp.json();
      const latest = Array.isArray(json?.data) ? json.data[0] : null;
      if (!resp.ok || !latest) {
        setCustomerStatusNotice('No saved onboarding drafts found for this customer account.');
        return;
      }
      setSavedApplicationId(latest.id);
      if (latest.draftPayload?.school) setSchool(prev => ({ ...prev, ...latest.draftPayload.school }));
      if (latest.draftPayload?.configuration) setConfiguration(prev => ({ ...prev, ...latest.draftPayload.configuration }));
      if (latest.draftPayload?.administrator) setAdministrator(prev => ({ ...prev, ...latest.draftPayload.administrator }));
      if (Array.isArray(latest.selectedFeatures) && latest.selectedFeatures.length > 0) {
        setSelectedFeatures(latest.selectedFeatures);
      }
      if (typeof latest.currentStep === 'number' && latest.currentStep >= 1 && latest.currentStep <= 4) {
        setStep(latest.currentStep);
      }
      setCustomerStatusNotice(`Resumed saved application "${latest.institutionName}" at Step ${latest.currentStep}.`);
    } catch {
      setCustomerStatusNotice('Unable to load saved onboarding drafts.');
    }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center overflow-y-auto bg-black/80 p-3 sm:p-6">
      <section className={`my-auto w-full ${wizardMode === 'ai_advisor' ? 'max-w-5xl' : 'max-w-3xl'} rounded-2xl border border-slate-700 bg-slate-900 p-5 text-white shadow-2xl sm:p-8`}>
        <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-xs font-bold uppercase tracking-widest text-purple-300">School instance registration</p>
            <h2 className="mt-1 text-2xl font-bold">Create a school environment</h2>
            {wizardMode === 'guided_form' && step < 5 && <p className="mt-2 text-sm text-slate-400">Step {step} of 4</p>}
            {wizardMode === 'ai_advisor' && (
              <p className="mt-2 text-sm text-slate-400">Conversational Text &amp; Voice Provisioning Intelligence</p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-slate-700 bg-slate-950 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setWizardMode('guided_form')}
                className={`whitespace-nowrap rounded-md px-3 py-1.5 font-semibold transition-colors ${
                  wizardMode === 'guided_form'
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Guided Form
              </button>
              <button
                type="button"
                onClick={() => setWizardMode('ai_advisor')}
                className={`whitespace-nowrap rounded-md px-3 py-1.5 font-semibold transition-colors ${
                  wizardMode === 'ai_advisor'
                    ? 'bg-purple-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                AI Provisioning Advisor
              </button>
            </div>
            <button
              type="button"
              onClick={() => setCustomerSavePanelOpen(open => !open)}
              className="whitespace-nowrap rounded-lg border border-purple-700/70 bg-purple-950/50 px-3 py-1.5 text-xs font-semibold text-purple-200 hover:bg-purple-900/60"
            >
              {customerToken ? 'Save / Resume Draft' : 'Customer Sign-In (Save/Resume)'}
            </button>
            <button onClick={onClose} className="rounded-lg px-3 py-2 text-slate-400 hover:bg-slate-800 hover:text-white" aria-label="Close registration">✕</button>
          </div>
        </div>

        {customerSavePanelOpen && (
          <div className="mb-6 rounded-xl border border-purple-800/60 bg-slate-950/90 p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-bold text-purple-300 uppercase tracking-wider">Central IAM Institutional Customer Account</span>
              {savedApplicationId && <span className="font-mono text-emerald-400">Draft ID: {savedApplicationId.slice(0, 8)}</span>}
            </div>
            {!customerToken ? (
              <div className="grid gap-2 sm:grid-cols-3">
                <input
                  type="email"
                  placeholder="Institutional email"
                  value={customerEmail}
                  onChange={e => setCustomerEmail(e.target.value)}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-white"
                />
                <input
                  type="password"
                  placeholder="Password (10+ chars)"
                  value={customerPassword}
                  onChange={e => setCustomerPassword(e.target.value)}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-white"
                />
                <input
                  type="text"
                  placeholder="Full name (for new account)"
                  value={customerFullName}
                  onChange={e => setCustomerFullName(e.target.value)}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-white"
                />
                <div className="sm:col-span-3 flex flex-wrap gap-2">
                  <button type="button" onClick={() => void handleCustomerAuth('login')} className="rounded-lg bg-purple-600 px-3 py-1.5 font-semibold text-white hover:bg-purple-500">
                    Sign In
                  </button>
                  <button type="button" onClick={() => void handleCustomerAuth('register')} className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold text-slate-200 hover:bg-slate-700">
                    Create Customer Account
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => void handleSaveOnboardingDraft()} className="rounded-lg bg-purple-600 px-3 py-1.5 font-semibold text-white hover:bg-purple-500">
                  Save Draft to Cloud
                </button>
                <button type="button" onClick={() => void handleResumeLatestDraft()} className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold text-slate-200 hover:bg-slate-700">
                  Resume Saved Draft
                </button>
              </div>
            )}
            {customerStatusNotice && <p className="text-slate-300">{customerStatusNotice}</p>}
          </div>
        )}

        {wizardMode === 'ai_advisor' && (
          <CfipreProvisioningAssistant
            authToken={customerToken || unifiedApiClient.getActiveToken()}
            initialSchoolName={school.name}
            onRequireSignIn={() => setCustomerSavePanelOpen(true)}
          />
        )}

        {wizardMode === 'guided_form' && step === 1 && (
          <form onSubmit={event => { event.preventDefault(); setStep(2); }} className="grid gap-4 sm:grid-cols-2">
            <Field label="School name" value={school.name} onChange={value => updateSchool('name', value)} />
            <Field label="Display name" value={school.displayName} onChange={value => updateSchool('displayName', value)} />
            <Field label="Short name" value={school.shortName} onChange={value => updateSchool('shortName', value)} />
            <Field label="Unique school slug" value={school.slug} onChange={value => { setSlugEdited(true); updateSchool('slug', value); }} />
            <Field label="School type" value={school.schoolType} onChange={value => updateSchool('schoolType', value)} />
            <label className="block text-sm text-slate-300">
              <span className="mb-1.5 block">Country</span>
              <input list="school-country-list" value={school.country} onChange={event => updateSchool('country', event.target.value)} required className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5" />
              <datalist id="school-country-list">{Object.keys(COUNTRY_DEFAULTS).map(country => <option key={country} value={country} />)}</datalist>
            </label>
            <Field label="State / province" value={school.stateProvince} onChange={value => updateSchool('stateProvince', value)} />
            <Field label="City" value={school.city} onChange={value => updateSchool('city', value)} />
            <Field label="Official school email" type="email" value={school.officialContactEmail} onChange={value => updateSchool('officialContactEmail', value)} />
            <Field label="Telephone" type="tel" value={school.telephone} onChange={value => updateSchool('telephone', value)} />
            <Field label="School website" type="url" required={false} value={school.website} onChange={value => updateSchool('website', value)} />
            <Field label="School motto" required={false} value={school.motto} onChange={value => updateSchool('motto', value)} />
            <div className="sm:col-span-2"><Field label="Physical address" value={school.physicalAddress} onChange={value => updateSchool('physicalAddress', value)} /></div>
            <h3 className="sm:col-span-2 mt-2 font-semibold text-white">School leadership contacts</h3>
            <Field label="Principal / headteacher name" required={false} value={school.principalName} onChange={value => updateSchool('principalName', value)} />
            <Field label="Principal email" type="email" required={false} value={school.principalEmail} onChange={value => updateSchool('principalEmail', value)} />
            <Field label="Principal telephone" type="tel" required={false} value={school.principalPhone} onChange={value => updateSchool('principalPhone', value)} />
            <Field label="ICT administrator name" required={false} value={school.ictAdministratorName} onChange={value => updateSchool('ictAdministratorName', value)} />
            <Field label="ICT administrator email" type="email" required={false} value={school.ictAdministratorEmail} onChange={value => updateSchool('ictAdministratorEmail', value)} />
            <Field label="ICT administrator telephone" type="tel" required={false} value={school.ictAdministratorPhone} onChange={value => updateSchool('ictAdministratorPhone', value)} />
            <h3 className="sm:col-span-2 mt-2 font-semibold text-white">Branding</h3>
            <Field label="Logo URL (HTTPS)" type="url" required={false} value={school.logoUrl} onChange={value => updateSchool('logoUrl', value)} />
            <Field label="Primary brand color" type="color" value={school.primaryBrandColor} onChange={value => updateSchool('primaryBrandColor', value)} />
            <Field label="Accent brand color" type="color" value={school.accentBrandColor} onChange={value => updateSchool('accentBrandColor', value)} />
            <div className="sm:col-span-2 rounded-xl border border-indigo-500/30 bg-indigo-950/20 p-3.5 space-y-2">
              <div className="text-xs font-semibold text-indigo-300">
                School Intelligence Layer (SIL) — Included Automatically
              </div>
              <p className="text-xs text-slate-400">
                Every provisioned school includes its own role-aware AI assistant. Choose an optional display name now (default:{' '}
                <strong className="text-slate-200">{school.name.trim() ? `${school.name.trim()} Intelligence` : 'School Intelligence'}</strong>
                ); authorised school leaders can rename it anytime without redeploying.
              </p>
              <Field
                label="Preferred School Intelligence (SIL) display name (optional)"
                required={false}
                value={school.preferredSilDisplayName}
                onChange={value => updateSchool('preferredSilDisplayName', value)}
              />
            </div>
            <h3 className="sm:col-span-2 mt-3 font-semibold text-white">
              Institutional Governance &amp; Legal Verification (No Individual Proprietor Required)
            </h3>
            <p className="sm:col-span-2 text-xs text-slate-400">
              Curriculum Server verifies educational institutions under their governing legal entity. Individual proprietor ownership is optional; schools may register through a Principal, Board Chairman, Board Secretary, Director, Trustee, or Government Officer with authority evidence.
            </p>
            <label className="block text-sm text-slate-300">
              <span className="mb-1.5 block">Governance structure</span>
              <select
                value={governanceClassification}
                onChange={e => setGovernanceClassification(e.target.value as InstitutionalGovernanceClassification)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-white"
              >
                <option value="corporate_governance">Corporate / Company Governance</option>
                <option value="board_of_governors">Board of Governors</option>
                <option value="incorporated_trustees">Incorporated Trustees / Mission</option>
                <option value="foundation_or_charitable_governance">Foundation / Charitable Trust</option>
                <option value="government_governance">Government / Public School Board</option>
                <option value="individual_proprietorship">Individual Proprietorship</option>
                <option value="other_recognized_governance">Other Recognized Governance</option>
              </select>
            </label>
            <label className="block text-sm text-slate-300">
              <span className="mb-1.5 block">Operating legal entity type</span>
              <select
                value={entityClassification}
                onChange={e => setEntityClassification(e.target.value as LegalEntityClassification)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-white"
              >
                <option value="incorporated_company">Incorporated Company (RC)</option>
                <option value="incorporated_trustees">Incorporated Trustees (IT)</option>
                <option value="registered_foundation">Registered Foundation</option>
                <option value="individual_proprietor">Individual Proprietor / Business Name (BN)</option>
                <option value="partnership">Partnership</option>
                <option value="government_institution">Government Institution (Non-CAC)</option>
                <option value="public_educational_authority">Public Educational Authority (Non-CAC)</option>
                <option value="other_recognized_legal_entity">Other Recognized Legal Entity</option>
              </select>
            </label>
            <Field
              label="Legal entity name (company, trustees, or government body)"
              required={false}
              value={legalEntityName}
              onChange={setLegalEntityName}
            />
            {school.country === 'Nigeria' &&
            entityClassification !== 'government_institution' &&
            entityClassification !== 'public_educational_authority' ? (
              <>
                <label className="block text-sm text-slate-300">
                  <span className="mb-1.5 block">Nigeria CAC registration type</span>
                  <select
                    value={cacCompanyType}
                    onChange={e => setCacCompanyType(e.target.value as NigerianCacCompanyType)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-white"
                  >
                    <option value="RC">RC — Incorporated Company</option>
                    <option value="BN">BN — Business Name / Proprietorship</option>
                    <option value="IT">IT — Incorporated Trustees</option>
                  </select>
                </label>
                <Field
                  label="CAC registration number (e.g. RC1234567)"
                  required={false}
                  value={registrationNumber}
                  onChange={setRegistrationNumber}
                />
              </>
            ) : (
              <Field
                label={
                  entityClassification === 'government_institution' ||
                  entityClassification === 'public_educational_authority'
                    ? 'Government gazette / establishment reference (CAC not required)'
                    : 'National corporate / institutional registry number'
                }
                required={false}
                value={registrationNumber}
                onChange={setRegistrationNumber}
              />
            )}
            <div className="sm:col-span-2">
              <Field
                label="Legal entity certificate / establishment document reference"
                required={false}
                value={legalEvidenceRef}
                onChange={setLegalEvidenceRef}
              />
              {legalEvidenceRef.trim() && (
                <p className="mt-1 text-xs text-amber-300">
                  Document status: Uploaded — Pending Verification (documents are never auto-verified upon upload).
                </p>
              )}
            </div>

            <h3 className="sm:col-span-2 mt-2 font-semibold text-white">
              Educational Operating Authorization (Separate from CAC)
            </h3>
            <p className="sm:col-span-2 text-xs text-slate-400">
              CAC incorporation does not authorize school operation. Provide State/Federal Ministry of Education or Education Board registration details.
            </p>
            <Field
              label="Education regulator / issuing authority"
              required={false}
              value={eduIssuingAuthority}
              onChange={setEduIssuingAuthority}
            />
            <Field
              label="Educational approval certificate type"
              required={false}
              value={eduCertificateType}
              onChange={setEduCertificateType}
            />
            <Field
              label="Ministry / Education Board approval number"
              required={false}
              value={eduCertificateNumber}
              onChange={setEduCertificateNumber}
            />
            <Field
              label="School name on educational certificate"
              required={false}
              value={eduSchoolNameOnCert}
              onChange={setEduSchoolNameOnCert}
            />
            <div className="sm:col-span-2">
              <Field
                label="Educational approval certificate document reference"
                required={false}
                value={eduEvidenceRef}
                onChange={setEduEvidenceRef}
              />
              {eduEvidenceRef.trim() && (
                <p className="mt-1 text-xs text-amber-300">
                  Document status: Uploaded — Pending Verification (requires compliance review).
                </p>
              )}
            </div>

            <h3 className="sm:col-span-2 mt-2 font-semibold text-white">
              Registering Representative Authority &amp; Deferred Individual KYC
            </h3>
            <label className="block text-sm text-slate-300">
              <span className="mb-1.5 block">Registering representative role</span>
              <select
                value={representativeRole}
                onChange={e => setRepresentativeRole(e.target.value as InstitutionalRepresentativeRole)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-white"
              >
                <option value="principal">Principal</option>
                <option value="headteacher">Headteacher</option>
                <option value="board_chairman">Board Chairman</option>
                <option value="board_secretary">Board Secretary</option>
                <option value="director">Director</option>
                <option value="trustee">Trustee</option>
                <option value="proprietor">Proprietor</option>
                <option value="authorized_representative">Authorized Representative</option>
                <option value="government_authorized_officer">Government Authorized Officer</option>
              </select>
            </label>
            <label className="block text-sm text-slate-300">
              <span className="mb-1.5 block">Institutional authority evidence type</span>
              <select
                value={authorityEvidenceType}
                onChange={e => setAuthorityEvidenceType(e.target.value as AuthorityEvidenceType)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-white"
              >
                <option value="appointment_letter">Appointment Letter</option>
                <option value="board_resolution">Board Resolution</option>
                <option value="delegation_letter">Delegation / Authorization Letter</option>
                <option value="government_appointment_letter">Government Appointment Letter</option>
                <option value="cac_director_or_trustee_record">CAC Director / Trustee Record</option>
                <option value="proprietor_registration_certificate">Proprietor Registration Certificate</option>
                <option value="other_formal_authority_record">Other Formal Authority Record</option>
              </select>
            </label>
            <div className="sm:col-span-2">
              <Field
                label="Representative authority document reference"
                required={false}
                value={authorityEvidenceRef}
                onChange={setAuthorityEvidenceRef}
              />
              {authorityEvidenceRef.trim() && (
                <p className="mt-1 text-xs text-amber-300">
                  Document status: Uploaded — Pending Verification.
                </p>
              )}
            </div>
            <div className="sm:col-span-2 rounded-xl border border-indigo-700/50 bg-indigo-950/30 p-3.5 space-y-2.5">
              <div className="text-xs font-semibold uppercase tracking-wider text-indigo-300">
                Individual Representative Identity Verification (Optional at Onboarding — 6-Month Grace Period)
              </div>
              <p className="text-xs text-slate-200">{DEFERRED_INDIVIDUAL_KYC_DISCLOSURE}</p>
              <div className="flex flex-wrap gap-4 pt-1 text-xs text-slate-100">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="initialKycChoice"
                    checked={initialKycChoice === 'verify_later'}
                    onChange={() => setInitialKycChoice('verify_later')}
                  />
                  <span>Complete identity verification later (within 6 months of onboarding approval)</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="initialKycChoice"
                    checked={initialKycChoice === 'verify_now'}
                    onChange={() => setInitialKycChoice('verify_now')}
                  />
                  <span>Verify identity now after registration submission</span>
                </label>
              </div>
            </div>
            <div className="sm:col-span-2 flex justify-end">
              <button className="rounded-lg bg-purple-600 px-5 py-2.5 font-semibold hover:bg-purple-500">Continue</button>
            </div>
          </form>
        )}

        {wizardMode === 'guided_form' && step === 2 && (
          <form onSubmit={event => { event.preventDefault(); setStep(3); }} className="grid gap-4 sm:grid-cols-2">
            <Field label="Time zone" value={configuration.timeZone} onChange={value => setConfiguration(previous => ({ ...previous, timeZone: value }))} />
            <Field label="Currency (ISO code)" value={configuration.currency} onChange={value => setConfiguration(previous => ({ ...previous, currency: value.toUpperCase() }))} />
            <Field label="Default language" value={configuration.language} onChange={value => setConfiguration(previous => ({ ...previous, language: value }))} />
            <Field label="Academic session" value={configuration.academicSession} onChange={value => setConfiguration(previous => ({ ...previous, academicSession: value }))} />
            <Field label="Academic terms (comma-separated)" value={configuration.academicTermStructure.map(term => term.name).join(', ')} onChange={value => setConfiguration(previous => ({ ...previous, academicTermStructure: value.split(',').map(name => ({ name: name.trim() })).filter(term => term.name) }))} />
            <Field label="Education levels (comma-separated)" value={configuration.educationLevels.join(', ')} onChange={value => setConfiguration(previous => ({ ...previous, educationLevels: value.split(',').map(level => level.trim()).filter(Boolean) }))} />
            <div className="sm:col-span-2 flex justify-between">
              <button type="button" onClick={() => setStep(1)} className="rounded-lg border border-slate-700 px-5 py-2.5 text-slate-200">Back</button>
              <button className="rounded-lg bg-purple-600 px-5 py-2.5 font-semibold hover:bg-purple-500">Continue</button>
            </div>
          </form>
        )}

        {wizardMode === 'guided_form' && step === 3 && (
          <form onSubmit={event => { event.preventDefault(); setStep(4); }} className="space-y-4">
            <p className="text-sm text-slate-400">The administrator will receive a one-time email invitation and set a password after verifying access to the invited email address.</p>
            <Field label="First administrator full name" value={administrator.fullName} onChange={value => setAdministrator(previous => ({ ...previous, fullName: value }))} />
            <Field label="First administrator email" type="email" value={administrator.email} onChange={value => setAdministrator(previous => ({ ...previous, email: value }))} />
            <label className="block text-sm text-slate-300">
              <span className="mb-1.5 block">Application product</span>
              <select value={applicationId} onChange={event => setApplicationId(event.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5">
                {INITIAL_REGISTERED_APPLICATIONS.filter(app =>
                  app.lifecycleStatus === 'published' &&
                  INITIAL_REGISTERED_FEATURES.some(feature =>
                    feature.applicationAssociation === app.appId &&
                    feature.readiness?.includes('provisionable') &&
                    feature.readiness.includes('production_approved')
                  )
                ).map(app =>
                  <option key={app.appId} value={app.appId}>{app.name}</option>
                )}
              </select>
            </label>
            {templates.length > 0 && (
              <label className="block text-sm text-slate-300">
                <span className="mb-1.5 block">Provisionable application template (PostgreSQL catalog)</span>
                <select
                  value={selectedTemplateId}
                  onChange={event => {
                    const nextId = event.target.value;
                    setSelectedTemplateId(nextId);
                    const matched = templates.find(t => t.templateId === nextId);
                    if (matched?.defaultFeatures?.length) {
                      setSelectedFeatures(matched.defaultFeatures);
                    }
                  }}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5"
                >
                  {templates.map(tpl => (
                    <option key={`${tpl.templateId}-${tpl.templateVersion}`} value={tpl.templateId}>
                      {tpl.displayName} (v{tpl.templateVersion} • {tpl.category})
                    </option>
                  ))}
                </select>
              </label>
            )}
            {/* Authoritative 5-Suite Commercial Selector & Database Architecture */}
            <div className="sm:col-span-2 rounded-xl border border-purple-700/50 bg-slate-950/70 p-4 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="font-semibold text-white">5 Commercial Application Suites (Independent or Combined)</h3>
                  <p className="mt-1 text-xs text-slate-400">
                    Select any 1 to 5 suites. Mandatory Foundation F0 (school_instance_iam) is always provisioned automatically.
                  </p>
                </div>
                <span className="font-mono text-[11px] text-purple-300">
                  {resolvedTemplateId}@{resolvedTemplateVersion} · {suiteCompositionPreview.compositionHash}
                </span>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-2">
                {CANONICAL_FEATURE_SUITES.map(suite => {
                  const checked = selectedSuites.includes(suite.suiteId);
                  return (
                    <label
                      key={suite.suiteId}
                      className={`flex items-start gap-2.5 rounded-xl border p-3 text-xs cursor-pointer transition-colors ${
                        checked
                          ? 'border-purple-500 bg-purple-950/30 text-white'
                          : 'border-slate-800 bg-slate-900/60 text-slate-300 hover:border-slate-700'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={e => {
                          const nextChecked = e.target.checked;
                          setSelectedSuites(prev =>
                            nextChecked
                              ? Array.from(new Set([...prev, suite.suiteId]))
                              : prev.filter(id => id !== suite.suiteId)
                          );
                        }}
                        className="mt-0.5"
                      />
                      <span className="flex-1">
                        <span className="font-semibold text-white block">{suite.name}</span>
                        <span className="text-[11px] text-slate-400 block mt-0.5">
                          Included: {suite.requiredFeatureIds.join(', ')}
                          {suite.optionalFeatureIds.length > 0 ? ` · Optional: ${suite.optionalFeatureIds.join(', ')}` : ''}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>

              {(selectedSuites.includes('administration') || selectedSuites.includes('assessment') || selectedSuites.includes('logistics_support')) && (
                <div className="border-t border-slate-800 pt-3 space-y-2 text-xs">
                  <div className="font-semibold text-slate-300">Optional Suite Add-Ons &amp; F15 Campus Logistics Child Capabilities</div>
                  <div className="flex flex-wrap gap-4">
                    {selectedSuites.includes('administration') && (
                      <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={optionalSuiteFeatures.includes('cf_hr')}
                          onChange={e =>
                            setOptionalSuiteFeatures(prev =>
                              e.target.checked ? Array.from(new Set([...prev, 'cf_hr'])) : prev.filter(id => id !== 'cf_hr')
                            )
                          }
                        />
                        <span>Include F3 HR &amp; Payroll (cf_hr)</span>
                      </label>
                    )}
                    {selectedSuites.includes('assessment') && (
                      <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={optionalSuiteFeatures.includes('secure_cbt')}
                          onChange={e =>
                            setOptionalSuiteFeatures(prev =>
                              e.target.checked ? Array.from(new Set([...prev, 'secure_cbt'])) : prev.filter(id => id !== 'secure_cbt')
                            )
                          }
                        />
                        <span>Include F8 Secure CBT (secure_cbt)</span>
                      </label>
                    )}
                  </div>
                  {selectedSuites.includes('logistics_support') && (
                    <div className="grid gap-2 sm:grid-cols-2 pt-1">
                      {CAMPUS_LOGISTICS_CHILD_CAPABILITIES.map(child => {
                        const isDeferred = child.operationalStatus === 'readiness_gated_deferred';
                        return (
                          <label
                            key={child.capabilityId}
                            className={`flex items-start gap-2 rounded-lg border p-2 ${
                              isDeferred
                                ? 'border-amber-800/50 bg-amber-950/20 text-amber-200 opacity-80 cursor-not-allowed'
                                : 'border-slate-800 bg-slate-900/60 text-slate-200 cursor-pointer'
                            }`}
                          >
                            <input
                              type="checkbox"
                              disabled={isDeferred}
                              checked={campusLogisticsCapabilities.includes(child.capabilityId)}
                              onChange={e =>
                                setCampusLogisticsCapabilities(prev =>
                                  e.target.checked
                                    ? Array.from(new Set([...prev, child.capabilityId]))
                                    : prev.filter(id => id !== child.capabilityId)
                                )
                              }
                              className="mt-0.5"
                            />
                            <span>
                              <strong>{child.name}</strong>
                              {isDeferred ? ' (Deferred / Readiness-Gated)' : ''}
                              <span className="block font-mono text-[10px] text-slate-400">{child.capabilityId}</span>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              <div className="border-t border-slate-800 pt-3 grid gap-2 sm:grid-cols-3 text-xs">
                <label className="sm:col-span-3 block text-slate-300">
                  <span className="mb-1.5 block font-semibold">School Database Architecture (Zero Silent Fallback)</span>
                  <select
                    value={deploymentArchitecture}
                    onChange={e => setDeploymentArchitecture(e.target.value as DeploymentArchitecture)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                  >
                    <option value="shared_database">Shared PostgreSQL 17 (Supabase RLS Isolation)</option>
                    <option value="dedicated_database">Dedicated Standalone School Cloud SQL PostgreSQL 17 (EastForte GCP)</option>
                    <option value="dedicated_infrastructure">Dedicated Customer GCP Cloud SQL PostgreSQL 17 &amp; Runtime</option>
                  </select>
                </label>
                <div className="sm:col-span-3 text-[11px] text-slate-400">
                  Resolved F0–F15 Features ({suiteCompositionPreview.resolvedInstallOrder.length}):{' '}
                  <span className="font-mono text-slate-200">{suiteCompositionPreview.resolvedInstallOrder.join(', ')}</span>
                  {suiteCompositionPreview.autoIncludedDependencies.length > 0 && (
                    <span className="block text-amber-300 mt-0.5">
                      Auto-included prerequisite features: {suiteCompositionPreview.autoIncludedDependencies.join(', ')}
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="sm:col-span-2 rounded-xl border border-slate-700 p-4 space-y-4">
              <div>
                <h3 className="font-semibold text-white">Production-approved features</h3>
                <p className="mt-1 text-xs text-slate-400">
                  Only registry capabilities marked provisionable and production-approved are selectable. Mandatory dependencies are enforced automatically; optional/conditional dependencies are disclosed below.
                </p>
              </div>
              <div className="space-y-2.5">
                {INITIAL_REGISTERED_FEATURES.filter(feature =>
                  feature.applicationAssociation === applicationId &&
                  feature.readiness?.includes('provisionable') &&
                  feature.readiness.includes('production_approved')
                ).map(feature => {
                  const sevenTpl = getSevenFeatureTemplate(feature.featureId);
                  return (
                    <label key={feature.featureId} className="flex items-start gap-3 text-sm text-slate-200">
                      <input
                        type="checkbox"
                        checked={selectedFeatures.includes(feature.featureId)}
                        onChange={event => {
                          const checked = event.target.checked;
                          setSelectedFeatures(previous => {
                            if (checked) {
                              const next = new Set([...previous, feature.featureId]);
                              if (sevenTpl) {
                                for (const edge of sevenTpl.dependencyEdges) {
                                  if (edge.type === 'mandatory' && edge.targetKind === 'feature') {
                                    next.add(edge.targetId);
                                  }
                                }
                              }
                              return Array.from(next);
                            }
                            return previous.filter(id => id !== feature.featureId);
                          });
                        }}
                      />
                      <span className="flex-1">
                        <span className="font-medium text-white">{feature.name}</span>
                        <span className="ml-2 font-mono text-xs text-slate-500">{feature.featureId}</span>
                        {sevenTpl && (
                          <span className="mt-0.5 block text-[11px] text-slate-400">
                            Template {sevenTpl.templateId}@{sevenTpl.templateVersion}
                            {sevenTpl.dependencyEdges.some(e => e.targetId === 'central_ai_gateway')
                              ? ` · ${sevenTpl.dependencyEdges.find(e => e.targetId === 'central_ai_gateway')?.type === 'mandatory' ? 'Requires' : 'Optional'} central_ai_gateway`
                              : ''}
                          </span>
                        )}
                      </span>
                    </label>
                  );
                })}
              </div>

              {/* Central Shared Platform Service Dependencies */}
              <div className="border-t border-slate-800 pt-3 space-y-2">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  Central Shared Platform Services (Curriculum Server)
                </h4>
                <label className="flex items-start gap-3 text-xs text-slate-200">
                  <input
                    type="checkbox"
                    checked={centralAiGatewayActive}
                    disabled={centralAiGatewayRequired}
                    onChange={event => setCentralAiGatewaySelected(event.target.checked)}
                  />
                  <span>
                    <strong className="text-white">Central AI Gateway</strong>{' '}
                    <span className="font-mono text-slate-500">central_ai_gateway</span>
                    <span className="block text-slate-400">
                      {centralAiGatewayRequired
                        ? 'Auto-bound (mandatory for AI Curriculum Advisor or enabled AI generation features). Provider API keys remain strictly server-side.'
                        : 'Optional shared AI routing, quota enforcement, and Gemini gateway service owned by Curriculum Server.'}
                    </span>
                  </span>
                </label>
              </div>

              {/* Conditional Feature Settings */}
              {(questionBankEnabled || lessonPlanningEnabled || academicAnalyticsEnabled) && (
                <div className="border-t border-slate-800 pt-3 space-y-2 text-xs text-slate-300">
                  <h4 className="font-semibold uppercase tracking-wider text-slate-300">
                    Independent Feature Options
                  </h4>
                  {questionBankEnabled && (
                    <div className="flex flex-wrap gap-4">
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={questionBankAiEnabled}
                          onChange={e => setQuestionBankAiEnabled(e.target.checked)}
                        />
                        <span>Question Bank: Enable AI generation (binds central_ai_gateway)</span>
                      </label>
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={questionBankCbtEnabled}
                          onChange={e => setQuestionBankCbtEnabled(e.target.checked)}
                        />
                        <span>Question Bank: Enable optional CBT delivery link</span>
                      </label>
                    </div>
                  )}
                  {lessonPlanningEnabled && (
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={lessonPlanAiDraftingEnabled}
                        onChange={e => setLessonPlanAiDraftingEnabled(e.target.checked)}
                      />
                      <span>Lesson Planning: Enable AI drafting assistant (binds central_ai_gateway)</span>
                    </label>
                  )}
                  {academicAnalyticsEnabled && (
                    <div className="space-y-2">
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={analyticsCsvExportEnabled}
                          onChange={e => setAnalyticsCsvExportEnabled(e.target.checked)}
                        />
                        <span>Academic Analytics: Enable audited CSV/JSON exports</span>
                      </label>
                      {(!teacherDeliveryEnabled || !lessonPlanningEnabled) && (
                        <div className="rounded-lg border border-amber-700/60 bg-amber-950/30 p-2.5 text-[11px] text-amber-200">
                          <strong>Dependency Disclosure (Academic Analytics):</strong>{' '}
                          {!teacherDeliveryEnabled
                            ? 'Teacher Delivery Tracking is not selected — syllabus coverage and teacher delivery metrics will transparently report as unavailable rather than showing synthetic data. '
                            : ''}
                          {!lessonPlanningEnabled
                            ? 'Lesson Planning & Approval is not selected — lesson plan approval compliance metrics will be excluded.'
                            : ''}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {configurationBuildError && !messagingEnabled && (
                <p role="alert" className="text-xs text-rose-300">{configurationBuildError}</p>
              )}
            </div>
            {messagingEnabled && (
              <div className="sm:col-span-2 rounded-xl border border-slate-700 bg-slate-950/60 p-4 space-y-3">
                <div>
                  <h3 className="font-semibold text-white">SMS & WhatsApp Communication Gateway Configuration</h3>
                  <p className="mt-1 text-xs text-slate-400">
                    Connects this school instance to central_messaging. Provider credentials and webhook secrets stay exclusively in Curriculum Server vault storage.
                  </p>
                </div>
                <div className="grid gap-3 sm:grid-cols-2 text-xs text-slate-200">
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={messagingSettings.smsEnabled}
                      onChange={e => updateMessagingSettings({ smsEnabled: e.target.checked })}
                    />
                    <span>Enable SMS delivery</span>
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={messagingSettings.whatsappEnabled}
                      onChange={e => updateMessagingSettings({ whatsappEnabled: e.target.checked })}
                    />
                    <span>Enable WhatsApp delivery</span>
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={messagingSettings.authDeliveryEnabled}
                      onChange={e => updateMessagingSettings({ authDeliveryEnabled: e.target.checked })}
                    />
                    <span>Enable SMS/WhatsApp OTP & MFA</span>
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={messagingSettings.schoolCommsEnabled}
                      onChange={e => updateMessagingSettings({ schoolCommsEnabled: e.target.checked })}
                    />
                    <span>Enable parent/staff school broadcasts</span>
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={messagingSettings.fallbackEnabled}
                      onChange={e => updateMessagingSettings({ fallbackEnabled: e.target.checked })}
                    />
                    <span>Allow explicit secondary failover</span>
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={messagingSettings.shareTenantConfigWithFlow !== false}
                      onChange={e => updateMessagingSettings({ shareTenantConfigWithFlow: e.target.checked })}
                    />
                    <span>Share school config with Curriculum Flow</span>
                  </label>
                </div>
                <div className="grid gap-3 sm:grid-cols-2 text-sm text-slate-300">
                  <label className="block">
                    <span className="mb-1 block text-xs">Preferred channel</span>
                    <select
                      value={messagingSettings.preferredChannel}
                      onChange={e => updateMessagingSettings({ preferredChannel: e.target.value as MessagingGatewayChannel })}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    >
                      {messagingSettings.permittedChannels.map(ch => (
                        <option key={ch} value={ch}>{ch.toUpperCase()}</option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs">Auth OTP channel policy</span>
                    <select
                      value={messagingSettings.authChannelPolicy}
                      onChange={e => updateMessagingSettings({ authChannelPolicy: e.target.value as MessagingGatewayAuthPolicy })}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    >
                      {MESSAGING_GATEWAY_FEATURE_TEMPLATE.supportedAuthChannelPolicies.map(policy => (
                        <option key={policy} value={policy}>{policy}</option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs">Requested SMS Sender ID (3–11 chars)</span>
                    <input
                      type="text"
                      maxLength={11}
                      value={messagingSettings.smsSenderName || ''}
                      placeholder="e.g. CurricFlow"
                      onChange={e => updateMessagingSettings({ smsSenderName: e.target.value })}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs">WhatsApp E.164 Sender (if dedicated)</span>
                    <input
                      type="text"
                      value={messagingSettings.whatsappSenderNumber || ''}
                      placeholder="+2348000000000"
                      onChange={e => updateMessagingSettings({ whatsappSenderNumber: e.target.value })}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs">Daily quota</span>
                    <input
                      type="number"
                      min={0}
                      max={1000000}
                      value={messagingSettings.dailyQuota ?? 1000}
                      onChange={e => updateMessagingSettings({ dailyQuota: Math.max(0, Number(e.target.value || 0)) })}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs">Monthly quota</span>
                    <input
                      type="number"
                      min={0}
                      max={20000000}
                      value={messagingSettings.monthlyQuota ?? 20000}
                      onChange={e => updateMessagingSettings({ monthlyQuota: Math.max(0, Number(e.target.value || 0)) })}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums"
                    />
                  </label>
                </div>
                {configurationBuildError && (
                  <p role="alert" className="text-xs text-rose-300">{configurationBuildError}</p>
                )}
              </div>
            )}
            <h3 className="sm:col-span-2 mt-2 font-semibold text-white">Commercial configuration (Authoritative Price Book)</h3>
            {priceVersionChangedNotice && (
              <div className="sm:col-span-2 rounded-xl border border-amber-500/50 bg-amber-950/50 p-3 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-2">
                <span>{priceVersionChangedNotice}</span>
                <button
                  type="button"
                  onClick={() => {
                    void commercialBillingClient.getActiveCatalog().then(({ catalog }) => {
                      setPublishedCatalog(catalog);
                      if (catalog.available && catalog.priceBookVersionId && catalog.versionCode) {
                        setPriceBookVersionId(catalog.priceBookVersionId);
                        setPriceReference(catalog.versionCode);
                        setPriceVersionChangedNotice(null);
                      }
                    });
                  }}
                  className="px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-semibold"
                >
                  Reconfirm Latest Published Pricing
                </button>
              </div>
            )}
            {publishedCatalog?.available && publishedCatalog.publicPlans.length > 0 && (
              <label className="sm:col-span-2 block text-sm text-slate-300">
                <span className="mb-1.5 block">Published Commercial Plan ({publishedCatalog.versionCode})</span>
                <select
                  value={planReference}
                  onChange={event => {
                    const nextServiceId = event.target.value;
                    setPlanReference(nextServiceId);
                    if (publishedCatalog.priceBookVersionId && publishedCatalog.versionCode) {
                      setPriceBookVersionId(publishedCatalog.priceBookVersionId);
                      setPriceReference(publishedCatalog.versionCode);
                    }
                  }}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-white"
                >
                  {publishedCatalog.publicPlans.map(plan => (
                    <option key={plan.serviceId} value={plan.serviceId}>
                      {plan.name} ({plan.serviceId})
                      {plan.isCustomQuote ? ' — Custom Quotation' : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="block text-sm text-slate-300">
              <span className="mb-1.5 block">Commercial model</span>
              <select value={commercialModel} onChange={event => setCommercialModel(event.target.value as typeof commercialModel)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5">
                <option value="monthly">Monthly subscription</option>
                <option value="annual">Annual subscription</option>
                <option value="lease_to_own">Lease-to-own (institutional equity)</option>
              </select>
            </label>
            {validatedQuote ? (
              <div className="rounded-xl border border-emerald-700/50 bg-emerald-950/30 p-3 text-xs text-emerald-200 space-y-1">
                <div className="font-semibold text-emerald-100">
                  Server-Verified Published Quote ({validatedQuote.versionCode})
                </div>
                {validatedQuote.isCustomQuote ? (
                  <div>Custom institutional quotation — Finance architecture review required.</div>
                ) : (
                  <>
                    <div>
                      Base Tariff:{' '}
                      <strong className="font-mono text-white">
                        ₦{Math.round(validatedQuote.authoritativeAmountNgn || 0).toLocaleString('en-NG')}
                      </strong>{' '}
                      + {validatedQuote.vatRatePercent}% VAT (₦{Math.round(validatedQuote.vatAmountNgn).toLocaleString('en-NG')})
                    </div>
                    <div>
                      Gross Payable:{' '}
                      <strong className="font-mono text-emerald-300">
                        ₦{Math.round(validatedQuote.grossAmountNgn || 0).toLocaleString('en-NG')}
                      </strong>
                    </div>
                  </>
                )}
              </div>
            ) : publishedCatalog && !publishedCatalog.available && !isControlPlaneAdmin ? (
              <div className="sm:col-span-2 rounded-xl border border-amber-700/50 bg-amber-950/30 p-3.5 text-xs text-amber-200 space-y-1">
                <div className="font-semibold text-amber-100">
                  Authoritative Commercial Pricing Awaiting Publication
                </div>
                <p>
                  {publishedCatalog.unavailableReason ||
                    'Approved commercial pricing is awaiting Finance sign-off and publication. Submitting this registration requests an official Finance quotation with no unverified prices.'}
                </p>
              </div>
            ) : isControlPlaneAdmin ? (
              <>
                <Field label="Plan reference" value={planReference} onChange={setPlanReference} />
                <Field label="Pricing reference" value={priceReference} onChange={setPriceReference} />
                <Field label="Agreed amount (minor currency units)" required={false} value={agreedAmount} onChange={setAgreedAmount} />
              </>
            ) : null}
            <p className="sm:col-span-2 text-xs text-amber-300">
              Authoritative pricing is resolved server-side from the published commercial price book. Payment remains pending unless a verified provider or authorized manual approval records evidence.
            </p>
            <h3 className="sm:col-span-2 mt-2 font-semibold text-white">Domain request (not a DNS/TLS deployment)</h3>
            <Field label="Requested subdomain" required={false} value={requestedSubdomain} onChange={setRequestedSubdomain} />
            <Field label="Requested custom domain" required={false} value={requestedCustomDomain} onChange={setRequestedCustomDomain} />
            <div className="flex justify-between">
              <button type="button" onClick={() => setStep(2)} className="rounded-lg border border-slate-700 px-5 py-2.5 text-slate-200">Back</button>
              <button className="rounded-lg bg-purple-600 px-5 py-2.5 font-semibold hover:bg-purple-500">Review registration</button>
            </div>
          </form>
        )}

        {wizardMode === 'guided_form' && step === 4 && (
          <div className="space-y-5">
            <div className="rounded-xl border border-slate-700 bg-slate-950/60 p-4 text-sm">
              <h3 className="mb-2 font-semibold text-white">School</h3>
              <p>{school.displayName} · {school.schoolType}</p>
              <p className="text-slate-400">{school.city}, {school.stateProvince}, {school.country}</p>
              <p className="mt-3 text-slate-300">{configuration.timeZone} · {configuration.currency} · {configuration.language}</p>
              <p className="text-slate-400">{configuration.academicSession} · {configuration.academicTermStructure.map(term => term.name).join(', ')}</p>
              <p className="mt-2 text-slate-300">Slug: {school.slug} · Short name: {school.shortName}</p>
              <p className="mt-2 text-xs text-emerald-300">
                Mandatory Authentication Foundation: School Instance Reusable Authentication Template (SIRAT v1.0.0) — isolated school sessions, CMAG OTP, Google OIDC with explicit linking, and Central IAM verification boundary.
              </p>
              <h3 className="mb-2 mt-4 font-semibold text-white">First administrator</h3>
              <p>{administrator.fullName} · {administrator.email}</p>
              <p className="mt-3 text-slate-400">
                Product: {applicationId} · Template: {resolvedTemplateId}@{resolvedTemplateVersion} · Architecture: {deploymentArchitecture} ({suiteCompositionPreview.databaseArchitecture.provider})
              </p>
              <p className="text-slate-400">
                Selected Suites ({selectedSuites.length}): {selectedSuites.length > 0 ? selectedSuites.join(', ') : 'Foundation F0 only'}
                {effectiveOptionalSuiteFeatures.length > 0 ? ` · Optional: ${effectiveOptionalSuiteFeatures.join(', ')}` : ''}
                {effectiveLogisticsCapabilities.length > 0 ? ` · F15 Logistics Children: ${effectiveLogisticsCapabilities.join(', ')}` : ''}
              </p>
              <p className="text-slate-400">
                Resolved Canonical Features: {suiteCompositionPreview.resolvedInstallOrder.join(', ')} · Composition Hash: {suiteCompositionPreview.compositionHash}
              </p>
              <p className="text-slate-400">
                Commercial: {commercialModel} · {planReference} / {priceReference} · {configuration.currency}
              </p>
              <p className="text-slate-400">
                Domain requests: {requestedSubdomain || 'none'} {requestedCustomDomain ? `· ${requestedCustomDomain}` : ''}
              </p>
              <h3 className="mb-1.5 mt-4 font-semibold text-white">Institutional verification &amp; deferred individual KYC</h3>
              <p className="text-slate-300">
                Governance: {governanceClassification} · Entity type: {entityClassification} · Representative role: {representativeRole}
              </p>
              <p className="text-slate-400">
                Legal entity: {legalEntityName || school.name || '—'} {registrationNumber ? `(${registrationNumber})` : ''} · Educational regulator: {eduIssuingAuthority}
              </p>
              <p className="text-slate-400">
                Individual KYC timing: {initialKycChoice === 'verify_now' ? 'Verify now after submission' : 'Deferred — complete within 6 months of onboarding approval'}
              </p>
              <p className="mt-2 text-xs text-amber-300">
                No payment, DNS, TLS, CAC verification, educational authorization, individual KYC, dedicated database, or external deployment will be reported as verified by this submission.
              </p>
            </div>
            {!isControlPlaneAdmin && (
              <div className="rounded-xl border border-purple-700/60 bg-slate-950/90 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="text-sm font-semibold text-purple-200">
                      Institutional Customer Authentication (Central IAM)
                    </h4>
                    <p className="text-xs text-slate-400">
                      Sign in or create your customer account to submit a durable school provisioning request. Standalone infrastructure provisioning requires mandatory Platform Administrator human approval after submission.
                    </p>
                  </div>
                  {customerToken && (
                    <span className="rounded-md border border-emerald-700/70 bg-emerald-950/60 px-2.5 py-1 text-xs font-semibold text-emerald-300">
                      Customer Session Verified
                    </span>
                  )}
                </div>
                {!customerToken && (
                  <div className="grid gap-3 sm:grid-cols-3">
                    <input
                      type="email"
                      placeholder="Institutional customer email"
                      value={customerEmail}
                      onChange={e => setCustomerEmail(e.target.value)}
                      className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white"
                    />
                    <input
                      type="password"
                      placeholder="Password (12+ chars, A-Z, a-z, 0-9)"
                      value={customerPassword}
                      onChange={e => setCustomerPassword(e.target.value)}
                      className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white"
                    />
                    <input
                      type="text"
                      placeholder="Full name (for new account)"
                      value={customerFullName}
                      onChange={e => setCustomerFullName(e.target.value)}
                      className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white"
                    />
                    <div className="sm:col-span-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void handleCustomerAuth('login')}
                        className="rounded-lg bg-purple-600 px-4 py-2 text-xs font-semibold text-white hover:bg-purple-500"
                      >
                        Sign In as Customer
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCustomerAuth('register')}
                        className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700"
                      >
                        Create Customer Account
                      </button>
                    </div>
                  </div>
                )}
                {customerStatusNotice && <p className="text-xs text-slate-300">{customerStatusNotice}</p>}
              </div>
            )}
            {error && <p role="alert" className="rounded-lg border border-rose-700/60 bg-rose-950/40 p-3 text-sm text-rose-200">{error}</p>}
            <div className="flex justify-between">
              <button onClick={() => setStep(3)} className="rounded-lg border border-slate-700 px-5 py-2.5 text-slate-200">Back</button>
              <button
                disabled={isSubmitting || (!isControlPlaneAdmin && !customerToken)}
                onClick={submitRegistration}
                className="rounded-lg bg-purple-600 px-5 py-2.5 font-semibold disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isSubmitting
                  ? 'Submitting registration…'
                  : isControlPlaneAdmin
                    ? 'Confirm and create school'
                    : 'Submit School Provisioning Request'}
              </button>
            </div>
          </div>
        )}

        {wizardMode === 'guided_form' && step === 5 && customerSubmission && !result && !operation && (
          <div className="space-y-4">
            <div className="rounded-xl border border-emerald-700/50 bg-slate-950/70 p-5 space-y-4">
              <div>
                <p className="text-xs font-bold uppercase tracking-wider text-emerald-400">
                  Durable Customer Provisioning Request Recorded
                </p>
                <h3 className="mt-1 text-lg font-semibold text-white">
                  {customerSubmission.institutionName} ({customerSubmission.requestReference})
                </h3>
              </div>
              <dl className="grid gap-3 text-sm sm:grid-cols-2">
                <div><dt className="text-slate-400">Application ID</dt><dd className="break-all font-mono text-xs">{customerSubmission.applicationId}</dd></div>
                <div><dt className="text-slate-400">Activation Lifecycle</dt><dd className="font-semibold text-amber-300">{customerSubmission.activationStatus}</dd></div>
                <div><dt className="text-slate-400">Governance Gate</dt><dd className="text-purple-200">Awaiting Platform Administrator Human Approval</dd></div>
                <div><dt className="text-slate-400">Commercial Catalog Validation</dt><dd>{customerSubmission.commercialCatalogStatus === 'validated_against_published_catalog' ? `Validated (${customerSubmission.validatedPriceBookVersionCode} · ${customerSubmission.validatedPlanServiceId})` : 'Official Finance Quotation Requested (Price Book Unpublished)'}</dd></div>
                <div><dt className="text-slate-400">Submitted At</dt><dd>{new Date(customerSubmission.submittedAt).toLocaleString()}</dd></div>
                <div><dt className="text-slate-400">Autonomous Infrastructure</dt><dd>Disabled (Human-in-the-loop approval mandatory)</dd></div>
              </dl>
              {!customerPaymentStatus && approvedIiapeProfile && (
                <div className="border-t border-slate-800 pt-4 space-y-3">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-purple-300">
                    Authoritative Commercial Proposal
                  </h4>
                  <p className="text-xs text-slate-300">
                    Your architecture profile (v{approvedIiapeProfile.version}) is linked. Generate an immutable commercial quotation priced strictly from the published Price Book.
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={proposalBillingPeriod}
                      onChange={e => setProposalBillingPeriod(e.target.value as 'annual' | 'monthly' | 'lease_to_own')}
                      className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-white"
                    >
                      <option value="annual">Annual Billing</option>
                      <option value="monthly">Monthly Billing</option>
                      <option value="lease_to_own">Lease-to-Own</option>
                    </select>
                    <button
                      type="button"
                      disabled={commercialActionBusy}
                      onClick={() => void handleCreateCommercialProposal()}
                      className="rounded-lg bg-purple-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-purple-500 disabled:opacity-60"
                    >
                      {commercialActionBusy ? 'Generating Proposal…' : 'Generate Authoritative Commercial Proposal'}
                    </button>
                  </div>
                  {commercialActionNotice && (
                    <p className="text-xs text-amber-200">{commercialActionNotice}</p>
                  )}
                </div>
              )}
              {customerPaymentStatus && (
                <div className="border-t border-slate-800 pt-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-xs font-bold uppercase tracking-wider text-purple-300">
                      Commercial Agreement, Invoice &amp; Payment Settlement
                    </h4>
                    <span className="font-mono text-xs text-slate-300">
                      {customerPaymentStatus.currency} {(customerPaymentStatus.totalDueMinor / 100).toLocaleString('en-NG')}
                    </span>
                  </div>
                  <dl className="grid gap-2 text-xs sm:grid-cols-4">
                    <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2">
                      <dt className="text-slate-400">Agreement</dt>
                      <dd className="font-semibold text-white uppercase">{customerPaymentStatus.agreementStatus}</dd>
                    </div>
                    <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2">
                      <dt className="text-slate-400">Invoice</dt>
                      <dd className="font-mono text-slate-200">{customerPaymentStatus.invoiceReference || 'Not issued'}</dd>
                    </div>
                    <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2">
                      <dt className="text-slate-400">Settlement</dt>
                      <dd className={`font-semibold uppercase ${customerPaymentStatus.settlementStatus === 'verified' || customerPaymentStatus.settlementStatus === 'zero_payment_authorized' ? 'text-emerald-300' : 'text-amber-300'}`}>
                        {customerPaymentStatus.settlementStatus}
                      </dd>
                    </div>
                    <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2">
                      <dt className="text-slate-400">Entitlement</dt>
                      <dd className={`font-semibold uppercase ${customerPaymentStatus.entitlementStatus === 'active' ? 'text-emerald-300' : 'text-slate-300'}`}>
                        {customerPaymentStatus.entitlementStatus}
                      </dd>
                    </div>
                  </dl>
                  {(customerPaymentStatus.commercialSnapshotHash ||
                    customerPaymentStatus.receipts.length > 0 ||
                    customerPaymentStatus.subscription) && (
                    <dl className="grid gap-2 text-xs sm:grid-cols-3">
                      {customerPaymentStatus.commercialSnapshotHash && (
                        <div className="rounded-lg border border-slate-800 bg-slate-900/50 p-2">
                          <dt className="text-slate-400">Commercial Snapshot</dt>
                          <dd className="font-mono text-slate-200">{customerPaymentStatus.commercialSnapshotHash.slice(0, 16)}…</dd>
                        </div>
                      )}
                      {customerPaymentStatus.receipts.length > 0 && (
                        <div className="rounded-lg border border-slate-800 bg-slate-900/50 p-2">
                          <dt className="text-slate-400">Verified Receipt</dt>
                          <dd className="font-mono text-emerald-300">
                            {String((customerPaymentStatus.receipts[0] as Record<string, unknown>)?.receiptNumber || 'Issued')}
                          </dd>
                        </div>
                      )}
                      {customerPaymentStatus.subscription && (
                        <div className="rounded-lg border border-slate-800 bg-slate-900/50 p-2">
                          <dt className="text-slate-400">Subscription Lifecycle</dt>
                          <dd className="text-emerald-200">
                            {String((customerPaymentStatus.subscription as Record<string, unknown>)?.status || 'active')} · Next{' '}
                            {String((customerPaymentStatus.subscription as Record<string, unknown>)?.nextBillingDate || 'scheduled')}
                          </dd>
                        </div>
                      )}
                    </dl>
                  )}
                  {customerPaymentStatus.agreementStatus === 'proposed' && (
                    <button
                      type="button"
                      disabled={commercialActionBusy}
                      onClick={() => void handleAcceptCommercialAgreement()}
                      className="rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-60"
                    >
                      {commercialActionBusy ? 'Accepting Agreement…' : 'Accept Commercial Agreement & Issue Invoice'}
                    </button>
                  )}
                  {customerPaymentStatus.agreementStatus === 'accepted' &&
                    customerPaymentStatus.entitlementStatus !== 'active' && (
                      <div className="space-y-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <select
                            value={selectedPaymentProvider}
                            onChange={e => setSelectedPaymentProvider(e.target.value as 'paystack' | 'flutterwave')}
                            className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-white"
                          >
                            <option value="paystack">Paystack</option>
                            <option value="flutterwave">Flutterwave</option>
                          </select>
                          <button
                            type="button"
                            disabled={commercialActionBusy}
                            onClick={() => void handleInitializeCommercialPayment()}
                            className="rounded-lg bg-purple-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-purple-500 disabled:opacity-60"
                          >
                            {commercialActionBusy ? 'Initializing…' : 'Initialize Provider Payment'}
                          </button>
                        </div>
                        {paymentCheckoutUrl && (
                          <p className="text-xs text-slate-300 break-all">
                            Hosted checkout URL:{' '}
                            <a
                              href={paymentCheckoutUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-purple-300 underline"
                            >
                              {paymentCheckoutUrl}
                            </a>
                          </p>
                        )}
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="text"
                            placeholder="Provider payment reference"
                            value={paymentReferenceInput}
                            onChange={e => setPaymentReferenceInput(e.target.value)}
                            className="flex-1 min-w-[200px] rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white font-mono"
                          />
                          <button
                            type="button"
                            disabled={commercialActionBusy || !paymentReferenceInput.trim()}
                            onClick={() => void handleVerifyCommercialPayment()}
                            className="rounded-lg border border-emerald-600 bg-emerald-950/60 px-3.5 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-900/60 disabled:opacity-60"
                          >
                            Verify Settlement Independently
                          </button>
                        </div>
                      </div>
                    )}
                  {commercialActionNotice && (
                    <p className="text-xs text-amber-200">{commercialActionNotice}</p>
                  )}
                </div>
              )}
              {customerSubmission.nextSteps.length > 0 && (
                <div className="border-t border-slate-800 pt-3">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400 mb-2">Next Steps</h4>
                  <ul className="space-y-1.5 text-xs text-slate-300 list-disc pl-4">
                    {customerSubmission.nextSteps.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
            {error && <p role="alert" className="text-sm text-amber-200">{error}</p>}
            <div className="flex justify-end gap-3">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={refreshCustomerSubmission}
                className="rounded-lg border border-slate-600 px-4 py-2.5 text-slate-100 disabled:opacity-60"
              >
                {isSubmitting ? 'Refreshing…' : 'Refresh request status'}
              </button>
              <button type="button" onClick={onClose} className="rounded-lg bg-purple-600 px-5 py-2.5 font-semibold">
                Close
              </button>
            </div>
          </div>
        )}

        {wizardMode === 'guided_form' && step === 5 && (result || operation) && (
          <div className="space-y-4">
            <div className="rounded-xl border border-slate-700 bg-slate-950/60 p-4">
              <h3 className="text-lg font-semibold">Persisted provisioning status</h3>
              <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
                <div><dt className="text-slate-400">Operation</dt><dd>{operation?.status || result?.provisioningStatus || 'not started'}</dd></div>
                <div><dt className="text-slate-400">Attempts</dt><dd>{operation?.attemptCount ?? '—'}</dd></div>
                <div><dt className="text-slate-400">Configuration readiness</dt><dd>{result?.configurationReadiness || 'pending'}</dd></div>
                <div><dt className="text-slate-400">Application runtime readiness</dt><dd>{result?.applicationReadiness || 'pending'}</dd></div>
                <div><dt className="text-slate-400">Instance lifecycle</dt><dd>{result?.instanceStatus || 'not created'}</dd></div>
                <div><dt className="text-slate-400">Administrator invitation delivery</dt><dd>{result?.invitationDeliveryStatus || 'pending'}</dd></div>
                <div><dt className="text-slate-400">Administrator activation</dt><dd>{result?.administratorActivationStatus || 'pending'}</dd></div>
                <div><dt className="text-slate-400">Deployment</dt><dd>{result?.deploymentStatus || 'not verified'}</dd></div>
                {result && <div><dt className="text-slate-400">School</dt><dd>{result.schoolName} · {result.schoolId}</dd></div>}
                {result && <div><dt className="text-slate-400">Tenant</dt><dd className="break-all">{result.tenantId}</dd></div>}
                {result && <div><dt className="text-slate-400">Application instance</dt><dd className="break-all">{result.instanceId}</dd></div>}
                <div><dt className="text-slate-400">Operation ID</dt><dd className="break-all">{operation?.operationId || result?.operationId}</dd></div>
              </dl>
              {result?.deploymentStatus === 'manual_action_required' && (
                <p className="mt-3 text-xs text-amber-300">Requested DNS/TLS configuration is recorded for manual follow-up; no external deployment is claimed.</p>
              )}
              {operation?.error && <p role="alert" className="mt-3 text-sm text-rose-300">{operation.error.code}: {operation.error.message}</p>}
              {workflowSteps.length > 0 && (
                <div className="mt-4 pt-4 border-t border-slate-800 space-y-2">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                    Persisted provisioning workflow timeline
                  </h4>
                  <ol className="space-y-1.5 text-xs">
                    {workflowSteps.map(wfStep => (
                      <li
                        key={wfStep.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-2"
                      >
                        <span className="text-slate-200">
                          <span className="font-mono text-slate-400 mr-2">{wfStep.stepOrder}.</span>
                          {wfStep.stepName}
                        </span>
                        <span className={`font-mono uppercase px-2 py-0.5 rounded text-[10px] ${
                          wfStep.status === 'completed'
                            ? 'bg-emerald-950 text-emerald-300 border border-emerald-700'
                            : wfStep.status === 'failed'
                            ? 'bg-rose-950 text-rose-300 border border-rose-700'
                            : 'bg-slate-800 text-slate-300 border border-slate-700'
                        }`}>
                          {wfStep.status}
                        </span>
                      </li>
                    ))}
                  </ol>
                </div>
              )}
            </div>
            {error && <p role="alert" className="text-sm text-amber-200">{error}</p>}
            <div className="flex justify-end gap-3">
              {(result || operation) && (
                <button disabled={isSubmitting} onClick={refreshProvisioning} className="rounded-lg border border-slate-600 px-4 py-2.5 text-slate-100 disabled:opacity-60">
                  {isSubmitting ? 'Refreshing…' : 'Refresh status'}
                </button>
              )}
              {(operation?.retryable ||
                result?.invitationDeliveryStatus === 'retryable_failure' ||
                result?.invitationDeliveryStatus === 'pending') && (
                <button disabled={isSubmitting} onClick={retryProvisioning} className="rounded-lg border border-amber-600 px-4 py-2.5 text-amber-100 disabled:opacity-60">
                  {isSubmitting ? 'Retrying…' : 'Retry provisioning / invitation'}
                </button>
              )}
              <button onClick={onClose} className="rounded-lg bg-purple-600 px-5 py-2.5 font-semibold">Close</button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
