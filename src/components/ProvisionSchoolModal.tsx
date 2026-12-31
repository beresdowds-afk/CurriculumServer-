import React, { useEffect, useMemo, useState } from 'react';
import { 
  TenantSchoolApp, 
  BusinessModelType, 
  OptionalFeatureKey, 
  SchoolBrandProfile,
  CurriculumFlowBundleKey
} from '../types';
import {
  X,
  Sparkles,
  CreditCard,
  CheckCircle2,
  ArrowRight,
  ArrowLeft,
  Layers,
  Cpu,
  Check,
  Copy,
  Coins,
  Calendar,
  Award,
  AlertTriangle
} from 'lucide-react';
import { CURRICULUM_FLOW_BUNDLES } from '../data/bundleArchitectureData';
import { ReusableFeaturesProvisioningPanel } from './ReusableFeaturesProvisioningPanel';
import { REUSABLE_FEATURE_IDS, type ReusableFeatureId } from '../../packages/shared-types/src/reusableFeatures';
import { REUSABLE_FEATURE_CATALOG } from '../data/reusableFeatureCatalog';
import { unifiedApiClient } from '../services/unifiedApiClient';
import { commercialBillingClient } from '../services/commercialBillingClient';
import {
  AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE,
  type DeploymentArchitecture
} from '../data/applicationInstanceConfiguration';
import { composeSchoolApplicationProvisioning } from '../data/provisioningCompositionEngine';
import { CAMPUS_LOGISTICS_CHILD_CAPABILITIES } from '../data/canonicalSchoolFeatureCatalog';
import type {
  CampusLogisticsCapabilityId,
  CanonicalSchoolFeatureId,
  CanonicalFeatureSuiteId
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import type { PublicCommercialCatalog } from '../../packages/shared-types/src/commercialBillingArchitecture';
import type {
  MultiSuiteProvisioningLifecycleStage,
  SchoolProvisioningConfirmation
} from '../../packages/shared-types/src/apiContracts';

interface ProvisionSchoolModalProps {
  isOpen: boolean;
  onClose: () => void;
  onProvisionSuccess: (newTenant: TenantSchoolApp) => void;
  onCloneSuccess?: (newTenant: TenantSchoolApp) => void;
}

export const ProvisionSchoolModal: React.FC<ProvisionSchoolModalProps> = ({
  isOpen,
  onClose,
  onProvisionSuccess,
  onCloneSuccess
}) => {
  const [currentStep, setCurrentStep] = useState<1 | 2 | 3 | 4>(1);

  // Form State - Step 1: School Identity
  const [schoolName, setSchoolName] = useState('');
  const [shortName, setShortName] = useState('');
  const [locationState, setLocationState] = useState('Lagos State');
  const [country, _setCountry] = useState('Nigeria');
  const [address, setAddress] = useState('');
  const [principalName, setPrincipalName] = useState('');
  const [principalEmail, setPrincipalEmail] = useState('');
  const [principalPhone, setPrincipalPhone] = useState('');
  const [ictAdminName, setIctAdminName] = useState('');
  const [ictAdminEmail, setIctAdminEmail] = useState('');
  const [motto, _setMotto] = useState('Knowledge, Integrity, and Excellence');
  const [primaryColor, _setPrimaryColor] = useState('#1e3a8a');
  const [accentColor, _setAccentColor] = useState('#059669');

  // Governance Hierarchy State (Proprietor > Principal > ICT Technician) — zero hardcoded synthetic contacts
  const [provisionerRole, setProvisionerRole] = useState<'proprietor' | 'principal'>('proprietor');
  const [proprietorName, setProprietorName] = useState('');
  const [proprietorEmail, setProprietorEmail] = useState('');
  const [isPrincipalAlsoIctTechnician, setIsPrincipalAlsoIctTechnician] = useState(false);

  // Form State - Step 2: Business Model & Database Architecture (Authoritative Price Book only)
  const [businessModel, setBusinessModel] = useState<BusinessModelType>('yearly');
  const [deploymentArchitecture, setDeploymentArchitecture] = useState<DeploymentArchitecture>('shared_database');
  const [studentCapacity, setStudentCapacity] = useState<number>(1000);
  const [leaseAmortizationMonths, setLeaseAmortizationMonths] = useState<number>(24);
  const [publishedCatalog, setPublishedCatalog] = useState<PublicCommercialCatalog | null>(null);
  const [provisioningError, setProvisioningError] = useState<string>('');
  const [provisioningConfirmation, setProvisioningConfirmation] = useState<SchoolProvisioningConfirmation | null>(null);

  // Form State - Step 3: 5-Suite Commercial Licensing Model, Optional Suite Features & F15 Child Capabilities
  const [selectedBundles, setSelectedBundles] = useState<Record<CurriculumFlowBundleKey, boolean>>({
    administration: true,
    teaching: true,
    assessment: true,
    accounts_billing: true,
    logistics_support: false
  });
  const [optionalSuiteFeatures, setOptionalSuiteFeatures] = useState<Record<'cf_hr' | 'secure_cbt', boolean>>({
    cf_hr: false,
    secure_cbt: false
  });
  const [campusLogisticsCapabilities, setCampusLogisticsCapabilities] = useState<Record<CampusLogisticsCapabilityId, boolean>>({
    digital_library: false,
    boarding_hostel: false,
    school_transport: false,
    central_vehicle_tracking_integration: false
  });

  const [inAppFeatureOverrides, setInAppFeatureOverrides] = useState<Record<string, boolean>>({
    student_record: true,
    staff_record: true,
    attendance: true,
    punctuality: true,
    lesson_notes: true,
    delivery: true,
    monitoring: true,
    feedback: true,
    question_bank: true,
    tests: true,
    exams: true,
    results: true,
    fee_schedules: true,
    payments_psp: true,
    bursary_ledger: true,
    payroll_expenses: true,
    financial_analytics: true
  });

  // Legacy feature flags for compatibility
  const [enabledFeatures, setEnabledFeatures] = useState<Record<OptionalFeatureKey, boolean>>({
    ai_curriculum_advisor: false,
    adaptive_remedial_engine: false,
    biometric_rfid_gate: false,
    secure_cbt_lockdown: false,
    bursary_psp_multi_split: false,
    parent_ward_security_hub: false,
    custom_domain_whitelabel: false,
    hybrid_offline_sync: false,
    whatsapp_sms_broadcast: true,
    spanner_audit_trail: true
  });

  const selectedReusableFeatures: Record<ReusableFeatureId, boolean> = {
    adaptive_remedial_engine: Boolean(enabledFeatures.adaptive_remedial_engine),
    ai_curriculum_advisor: Boolean(enabledFeatures.ai_curriculum_advisor),
    secure_cbt_lockdown: Boolean(enabledFeatures.secure_cbt_lockdown),
    bursary_psp_multi_split: Boolean(enabledFeatures.bursary_psp_multi_split),
    parent_ward_security_hub: Boolean(enabledFeatures.parent_ward_security_hub)
  };

  // Messaging Gateway settings for whatsapp_sms_broadcast
  const [smsSenderId, setSmsSenderId] = useState('CurricFlow');
  const [whatsappNumber, setWhatsappNumber] = useState('');
  const [messagingAuthPolicy, setMessagingAuthPolicy] = useState<'sms_only' | 'whatsapp_only' | 'sms_then_whatsapp' | 'whatsapp_then_sms'>('sms_then_whatsapp');
  const [questionBankProvisioningEnabled, setQuestionBankProvisioningEnabled] = useState(false);
  const [questionBankSourceMode, setQuestionBankSourceMode] = useState<'school_owned_textbooks' | 'central_ai_textbook_bank'>('school_owned_textbooks');
  const [stepError, setStepError] = useState('');

  // Section 5 Multi-Suite Capacity, Region, Custom Domain & Bound Customer Approval
  const [expectedConcurrentUsers, setExpectedConcurrentUsers] = useState(150);
  const [deploymentRegion, setDeploymentRegion] = useState<'europe-west1' | 'europe-west4' | 'us-central1'>('europe-west1');
  const [requestedCustomDomain, setRequestedCustomDomain] = useState('');
  const [approvedCompositionHash, setApprovedCompositionHash] = useState<string | null>(null);
  const [lifecycleStage, setLifecycleStage] = useState<MultiSuiteProvisioningLifecycleStage>('draft_configuration');

  // Step 4: Provisioning Animation & Result State
  const [isProvisioning, setIsProvisioning] = useState(false);
  const [provisioningLogs, setProvisioningLogs] = useState<string[]>([]);
  const [createdTenant, setCreatedTenant] = useState<TenantSchoolApp | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    commercialBillingClient
      .getActiveCatalog()
      .then(({ catalog }) => {
        if (active) setPublishedCatalog(catalog);
      })
      .catch(() => {
        if (active) setPublishedCatalog(null);
      });
    return () => {
      active = false;
    };
  }, [isOpen]);

  const selectedSuiteIds = useMemo(
    () =>
      (Object.entries(selectedBundles) as Array<[CanonicalFeatureSuiteId, boolean]>)
        .filter(([, enabled]) => enabled)
        .map(([suiteId]) => suiteId),
    [selectedBundles]
  );

  const selectedOptionalFeatureIds = useMemo(
    () =>
      (Object.entries(optionalSuiteFeatures) as Array<[CanonicalSchoolFeatureId, boolean]>)
        .filter(([fid, enabled]) => {
          if (!enabled) return false;
          if (fid === 'cf_hr') return selectedBundles.administration;
          if (fid === 'secure_cbt') return selectedBundles.assessment;
          return true;
        })
        .map(([fid]) => fid),
    [optionalSuiteFeatures, selectedBundles.administration, selectedBundles.assessment]
  );

  const selectedLogisticsChildIds = useMemo(
    () =>
      selectedBundles.logistics_support
        ? (Object.entries(campusLogisticsCapabilities) as Array<[CampusLogisticsCapabilityId, boolean]>)
            .filter(([, enabled]) => enabled)
            .map(([childId]) => childId)
        : [],
    [campusLogisticsCapabilities, selectedBundles.logistics_support]
  );

  const compositionPreview = useMemo(
    () =>
      composeSchoolApplicationProvisioning({
        applicationId: 'app_curriculum_flow',
        compositionModel: 'application_plus_suites',
        selectedSuites: selectedSuiteIds,
        optionalSuiteFeatures: selectedOptionalFeatureIds,
        campusLogisticsCapabilities: selectedLogisticsChildIds,
        deploymentArchitecture,
        templateId: AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId,
        templateVersion: AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion
      }),
    [selectedSuiteIds, selectedOptionalFeatureIds, selectedLogisticsChildIds, deploymentArchitecture]
  );

  if (!isOpen) return null;

  const toggleBundle = (bundleKey: CurriculumFlowBundleKey) => {
    setSelectedBundles(prev => {
      const next = { ...prev, [bundleKey]: !prev[bundleKey] };
      const activeCount = Object.values(next).filter(Boolean).length;
      if (activeCount === 0) return prev;
      return next;
    });
  };

  const selectAllBundles = () => {
    setSelectedBundles({
      administration: true,
      teaching: true,
      assessment: true,
      accounts_billing: true,
      logistics_support: true
    });
  };

  const _toggleSubFeature = (featureKey: string) => {
    setInAppFeatureOverrides(prev => ({
      ...prev,
      [featureKey]: !prev[featureKey]
    }));
  };

  const selectedBundlesCount = selectedSuiteIds.length;
  const authoritativePlan = publishedCatalog?.available ? publishedCatalog.publicPlans[0] || null : null;

  const handleStartProvisioning = async () => {
    setProvisioningError('');
    setProvisioningConfirmation(null);
    setCreatedTenant(null);

    const trimmedSchoolName = schoolName.trim();
    const trimmedAdminEmail = principalEmail.trim();
    const trimmedAdminName = principalName.trim() || 'School Administrator';
    if (!trimmedSchoolName || !trimmedAdminEmail) {
      setStepError('Official School Name and Principal Email are required for authoritative provisioning.');
      setCurrentStep(1);
      return;
    }

    setIsProvisioning(true);
    setCurrentStep(4);
    setProvisioningLogs([
      `Submitting authoritative school provisioning request for "${trimmedSchoolName}" to POST /api/v1/schools/provision...`
    ]);

    const isApprovalBound = approvedCompositionHash === compositionPreview.compositionHash;
    if (!isApprovalBound) {
      setProvisioningError(
        'Explicit authenticated customer approval bound to the current composition snapshot hash is required before submission.'
      );
      setLifecycleStage('awaiting_customer_approval');
      return;
    }

    setLifecycleStage('readiness_evaluation');
    const slug = trimmedSchoolName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'school-instance';

    try {
      setLifecycleStage('provisioning_in_progress');
      const enabledFeatureIds = [
        'feat_school_administration_identity',
        ...REUSABLE_FEATURE_IDS.filter(fid => enabledFeatures[fid])
      ];
      const commercialModelValue: 'monthly' | 'annual' | 'lease_to_own' =
        businessModel === 'monthly'
          ? 'monthly'
          : businessModel === 'lease_to_own'
            ? 'lease_to_own'
            : 'annual';
      const billingIntervalValue: 'month' | 'year' | 'lease' =
        businessModel === 'monthly'
          ? 'month'
          : businessModel === 'lease_to_own'
            ? 'lease'
            : 'year';

      const resolvedCompositionHash = compositionPreview.compositionHash ?? '';
      const idempotencyKey = `prov_${slug}_${resolvedCompositionHash.slice(0, 16)}`;
      const correlationId = `corr_ui_${slug}_${resolvedCompositionHash.slice(0, 12)}`;
      const approvedAt = new Date().toISOString();
      const priceBookVersion = publishedCatalog?.available ? publishedCatalog.versionCode || '' : '';
      const response = await unifiedApiClient.provisionSchool(
        {
          school: {
            name: trimmedSchoolName,
            displayName: shortName.trim() || trimmedSchoolName,
            shortName: shortName.trim() || trimmedSchoolName.substring(0, 15),
            slug,
            schoolType: 'Comprehensive Secondary School',
            country: country || 'Nigeria',
            stateProvince: locationState || 'Lagos State',
            city: locationState || 'Lagos',
            physicalAddress: address || locationState || 'Main Campus',
            officialContactEmail: trimmedAdminEmail,
            telephone: principalPhone.trim(),
            motto: motto || undefined,
            principalName: trimmedAdminName,
            principalEmail: trimmedAdminEmail,
            principalPhone: principalPhone.trim() || undefined,
            ictAdministratorName: isPrincipalAlsoIctTechnician ? trimmedAdminName : (ictAdminName || trimmedAdminName),
            ictAdministratorEmail: isPrincipalAlsoIctTechnician ? trimmedAdminEmail : (ictAdminEmail || trimmedAdminEmail),
            primaryBrandColor: primaryColor || '#059669',
            accentBrandColor: accentColor || '#f59e0b'
          },
          configuration: {
            timeZone: 'Africa/Lagos',
            currency: 'NGN',
            language: 'en-NG',
            academicSession: `${new Date().getFullYear()}-${new Date().getFullYear() + 1}`,
            academicTermStructure: [{ name: 'Term 1' }, { name: 'Term 2' }, { name: 'Term 3' }],
            educationLevels: ['Primary', 'Secondary'],
            gradingConfiguration: {}
          },
          administrator: {
            fullName: trimmedAdminName,
            email: trimmedAdminEmail
          },
          applicationId: 'app_curriculum_flow',
          architecture: deploymentArchitecture,
          templateId: AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId,
          templateVersion: AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion,
          enabledFeatures: enabledFeatureIds,
          selectedSuites: selectedSuiteIds,
          canonicalFeatures: [...compositionPreview.resolvedInstallOrder],
          optionalSuiteFeatures: selectedOptionalFeatureIds,
          campusLogisticsCapabilities: selectedLogisticsChildIds,
          compositionSnapshotHash: compositionPreview.compositionHash ?? '',
          capacity: {
            expectedStudents: studentCapacity,
            expectedConcurrentUsers
          },
          customerApproval: {
            approved: true,
            approvedByEmail: trimmedAdminEmail,
            approvedAt,
            boundCompositionHash: compositionPreview.compositionHash ?? '',
            boundTemplateId: AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId,
            boundTemplateVersion: AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion,
            boundSuites: selectedSuiteIds,
            boundOptionalCapabilities: [...selectedOptionalFeatureIds, ...selectedLogisticsChildIds],
            boundArchitecture: deploymentArchitecture,
            boundDatabaseProvider: compositionPreview.databaseArchitecture.provider,
            boundRegion: deploymentRegion,
            boundPriceBookVersion: priceBookVersion || undefined
          },
          correlationId,
          commercial: {
            commercialModel: commercialModelValue,
            planReference: authoritativePlan?.serviceId || '',
            priceReference: priceBookVersion,
            priceBookVersionId: publishedCatalog?.priceBookVersionId || undefined,
            serviceId: authoritativePlan?.serviceId,
            currency: 'NGN',
            billingInterval: billingIntervalValue,
            agreedAmountMinor:
              businessModel === 'monthly' && authoritativePlan?.pricing.monthlyNgn
                ? Math.round(authoritativePlan.pricing.monthlyNgn * 100)
                : businessModel === 'yearly' && authoritativePlan?.pricing.yearlyNgn
                  ? Math.round(authoritativePlan.pricing.yearlyNgn * 100)
                  : undefined
          },
          deployment: {
            requestedSubdomain: slug,
            requestedCustomDomain: requestedCustomDomain.trim() || undefined,
            region: deploymentRegion,
            databaseProvider: compositionPreview.databaseArchitecture.provider
          }
        },
        idempotencyKey
      );

      setProvisioningConfirmation(response);
      const isDedicatedArch = deploymentArchitecture !== 'shared_database';
      if (response.instanceStatus === 'active' && response.provisioningStatus === 'ready') {
        setLifecycleStage('provisioned_and_activated');
      } else if (isDedicatedArch) {
        setLifecycleStage('awaiting_internal_approval');
      } else {
        setLifecycleStage('verification_in_progress');
      }
      setProvisioningLogs(prev => [
        ...prev,
        `Provisioning operation recorded: ${response.operationId} (status: ${response.provisioningStatus}).`,
        `Correlation ID: ${correlationId} · Composition Hash: ${resolvedCompositionHash.slice(0, 16)}…`,
        `Tenant ID: ${response.tenantId} · School ID: ${response.schoolId} · Instance ID: ${response.instanceId}.`,
        `Invitation delivery: ${response.invitationDeliveryStatus} · Admin activation: ${response.administratorActivationStatus}.`
      ]);

      const subdomain = `${slug}.curriculumflow.com.ng`;
      const brandProfile: SchoolBrandProfile = {
        id: `brand-${response.schoolId}`,
        schoolName: trimmedSchoolName,
        shortName: shortName.trim() || trimmedSchoolName.substring(0, 15),
        motto,
        establishedYear: new Date().getFullYear(),
        schoolType: 'Comprehensive Secondary School',
        accreditationNumber: 'PENDING_VERIFICATION',
        examCentreNumbers: { waec: '', neco: '' },
        crestLogoUrl: '',
        logoShape: 'shield',
        logoIconType: 'school',
        crestBadgePreset: 'emerald_prestige',
        principalSignatureUrl: '',
        principalName: trimmedAdminName,
        principalTitle: 'Principal & Executive Academic Director',
        stampSealUrl: '',
        watermarkText: `${trimmedSchoolName.toUpperCase()} • OFFICIAL`,
        brandTheme: {
          primaryColor: primaryColor || '#059669',
          secondaryColor: '#0f766e',
          accentColor: accentColor || '#f59e0b',
          presetKey: 'emerald_prestige'
        },
        contact: {
          primaryEmail: trimmedAdminEmail,
          admissionsEmail: trimmedAdminEmail,
          bursaryEmail: trimmedAdminEmail,
          principalEmail: trimmedAdminEmail,
          primaryPhone: principalPhone || '',
          alternatePhone: '',
          whatsappSupport: principalPhone || '',
          emergencyHelpline: '',
          officialWebsite: `https://${subdomain}`,
          studentPortalUrl: `https://${subdomain}/student`,
          parentPortalUrl: `https://${subdomain}/parent`,
          lmsUrl: `https://${subdomain}/lms`
        },
        address: {
          streetAddress: address || 'Main Campus',
          areaDistrict: locationState,
          city: locationState,
          state: locationState,
          country,
          postalCode: '',
          campusName: 'Main Campus',
          landmarks: ''
        },
        socialMedia: {
          facebookUrl: '',
          twitterXUrl: '',
          instagramUrl: '',
          linkedinUrl: '',
          youtubeUrl: '',
          tiktokUrl: '',
          telegramChannel: '',
          whatsappChannel: ''
        },
        academicAffiliation: 'Federal Ministry of Education / NERDC National Standard',
        status: 'published',
        publishedAt: new Date().toISOString(),
        publishedBy: 'Curriculum Server Control Plane',
        version: 1,
        lastSavedAt: new Date().toISOString(),
        lastSavedBy: 'Curriculum Server Control Plane',
        publishAuditHistory: []
      };

      const resolvedTier: TenantSchoolApp['subscriptionTier'] =
        businessModel === 'lease_to_own'
          ? 'Bespoke Lease-to-Own'
          : studentCapacity <= 500
            ? 'Starter Academy'
            : studentCapacity <= 1500
              ? 'Pro College'
              : 'Apex Enterprise';

      const newTenant: TenantSchoolApp = {
        id: response.tenantId,
        appId: response.instanceId,
        appSecret: 'MANAGED_SERVER_SIDE',
        publishableKey: response.instanceId,
        schoolName: trimmedSchoolName,
        schoolSlug: slug,
        subdomain,
        customDomain: undefined,
        locationState,
        country,
        address,
        principalName: trimmedAdminName,
        principalEmail: trimmedAdminEmail,
        principalPhone: principalPhone || '',
        ictAdminName: isPrincipalAlsoIctTechnician ? trimmedAdminName : (ictAdminName || trimmedAdminName),
        ictAdminEmail: isPrincipalAlsoIctTechnician ? trimmedAdminEmail : (ictAdminEmail || trimmedAdminEmail),
        provisionedByRole: provisionerRole,
        proprietorName: provisionerRole === 'proprietor' ? proprietorName : undefined,
        proprietorEmail: provisionerRole === 'proprietor' ? proprietorEmail : undefined,
        isPrincipalAlsoIctTechnician,
        principalAppointedBy: provisionerRole === 'proprietor' ? 'proprietor' : 'self_provisioned',
        ictTechnicianAppointedBy: isPrincipalAlsoIctTechnician ? 'principal' : provisionerRole,
        ictTechnicianAppointedByName: isPrincipalAlsoIctTechnician ? trimmedAdminName : undefined,
        businessModel,
        subscriptionTier: resolvedTier,
        subscriptionPricePerMonth: authoritativePlan?.pricing.monthlyNgn ?? 0,
        subscriptionPricePerYear: authoritativePlan?.pricing.yearlyNgn ?? 0,
        currency: 'NGN',
        status: response.instanceStatus === 'active' ? 'active' : 'trialing',
        subscriptionRenewDate: '',
        gracePeriodDays: 14,
        autoRenew: false,
        studentCapacity,
        activeStudentsCount: 0,
        facultyCount: 0,
        storageUsageMb: 0,
        maxStorageMb: 15000,
        uptimePercent90Days: 100,
        lastActiveTimestamp: 'Just now',
        databaseShardId: response.tenantId,
        databaseIsolationType: deploymentArchitecture === 'shared_database' ? 'isolated_tenant_schema' : 'dedicated_shard',
        provisionedFromTemplateVersion: `${AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId}@${AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion}`,
        clonedFromTemplateVersion: `${AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId}@${AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion}`,
        brandProfile,
        licensedBundles: selectedBundles,
        inAppFeatureOverrides,
        bundleUpgradeRequests: [],
        enabledFeatures,
        featureLifecycleStates: Object.fromEntries(
          REUSABLE_FEATURE_IDS.map(fid => [fid, enabledFeatures[fid] ? 'enabled' : 'available'])
        ) as unknown as TenantSchoolApp['featureLifecycleStates'],
        featureConfigurations: Object.fromEntries(
          REUSABLE_FEATURE_IDS.filter(fid => enabledFeatures[fid]).map(fid => [fid, REUSABLE_FEATURE_CATALOG[fid].defaultSettings])
        ),
        rateLimitReqPerMin: 1000,
        createdAt: new Date().toISOString(),
        provisionedByAdmin: 'Curriculum Server Control Plane',
        clonedByAdmin: 'Curriculum Server Control Plane',
        licenseHash: response.operationId,
        auditLogsCount: 1
      };

      setCreatedTenant(newTenant);
      if (onProvisionSuccess) {
        onProvisionSuccess(newTenant);
      } else if (onCloneSuccess) {
        onCloneSuccess(newTenant);
      }
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; code?: string; message?: string };
      const msg =
        errObj?.error ||
        (err instanceof Error ? err.message : errObj.message) ||
        'Provisioning request was rejected by the backend. Ensure you are authenticated as a Platform Administrator and PostgreSQL persistence is active.';
      setProvisioningError(msg);
      setLifecycleStage('provisioning_failed');
      setProvisioningLogs(prev => [...prev, `FAILED: ${msg}`]);
    } finally {
      setIsProvisioning(false);
    }
  };

  const copyToClipboard = (text: string, key: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/85 backdrop-blur-md animate-fadeIn">
      <div className="bg-slate-900 border border-slate-700/80 rounded-2xl max-w-3xl w-full shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-800 flex items-center justify-between bg-slate-950/80">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-emerald-950/80 border border-emerald-500/40 text-emerald-400">
              <Sparkles className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <span>Provision New School Instance</span>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-950 text-emerald-400 border border-emerald-800">
                  Step {currentStep} of 4
                </span>
              </h3>
              <p className="text-xs text-slate-400">
                Deploy an isolated CurriculumFlow instance with custom credentials and subscription licensing.
              </p>
            </div>
          </div>
          {!isProvisioning && (
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {/* Wizard Steps Indicator */}
        <div className="px-6 py-3 bg-slate-950/50 border-b border-slate-800/80 grid grid-cols-4 gap-2 text-xs">
          {[
            { step: 1, title: '1. Identity & Profile' },
            { step: 2, title: '2. Business Model' },
            { step: 3, title: '3. Optional Modules' },
            { step: 4, title: '4. Provision & Keys' }
          ].map(s => (
            <div
              key={s.step}
              className={`text-center py-1.5 rounded-lg font-semibold transition-colors ${
                currentStep === s.step
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : currentStep > s.step
                    ? 'bg-slate-800 text-emerald-400'
                    : 'text-slate-500 bg-slate-950/40'
              }`}
            >
              {s.title}
            </div>
          ))}
        </div>

        {/* Content Body */}
        <div className="p-6 overflow-y-auto no-scrollbar space-y-5">
          {/* STEP 1: School Identity */}
          {currentStep === 1 && (
            <div className="space-y-4 animate-fadeIn">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                Institutional Details & Admin Contacts
              </h4>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    Official School Name *
                  </label>
                  <input
                    type="text"
                    value={schoolName}
                    onChange={e => setSchoolName(e.target.value)}
                    placeholder="e.g. Queen's College Lagos or St. Gregory's College"
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    Short / Display Name
                  </label>
                  <input
                    type="text"
                    value={shortName}
                    onChange={e => setShortName(e.target.value)}
                    placeholder="e.g. Queen's College"
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    State / Jurisdiction
                  </label>
                  <input
                    type="text"
                    value={locationState}
                    onChange={e => setLocationState(e.target.value)}
                    placeholder="e.g. Lagos State, Abuja FCT, Rivers"
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                  />
                </div>

                {/* Institutional Governance Authority Hierarchy */}
                <div className="sm:col-span-2 p-3.5 rounded-xl bg-slate-950/80 border border-emerald-500/30 space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <span className="text-xs font-bold text-emerald-400 uppercase tracking-wider">
                        Institutional Governance & Provisioning Authority
                      </span>
                      <p className="text-[10px] text-slate-400 mt-0.5">
                        Proprietor &gt; Principal &gt; ICT Technician. ICT Tech cannot single-handedly provision.
                      </p>
                    </div>
                    <span className="text-[9px] bg-emerald-500/20 text-emerald-300 px-2 py-0.5 rounded font-mono">
                      Strict Hierarchy
                    </span>
                  </div>

                  {/* Provisioner Role Selection */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <button
                      type="button"
                      onClick={() => setProvisionerRole('proprietor')}
                      className={`p-2.5 rounded-lg border text-left transition-all ${
                        provisionerRole === 'proprietor'
                          ? 'bg-emerald-950/60 border-emerald-500 text-white ring-1 ring-emerald-500/30'
                          : 'bg-slate-900 border-slate-800 text-slate-300'
                      }`}
                    >
                      <div className="font-semibold text-xs flex items-center justify-between">
                        <span>School Proprietor</span>
                        {provisionerRole === 'proprietor' && <Check className="w-3 h-3 text-emerald-400" />}
                      </div>
                      <span className="text-[10px] text-slate-400 block mt-0.5">Appoints Principal & ICT</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setProvisionerRole('principal')}
                      className={`p-2.5 rounded-lg border text-left transition-all ${
                        provisionerRole === 'principal'
                          ? 'bg-emerald-950/60 border-emerald-500 text-white ring-1 ring-emerald-500/30'
                          : 'bg-slate-900 border-slate-800 text-slate-300'
                      }`}
                    >
                      <div className="font-semibold text-xs flex items-center justify-between">
                        <span>School Principal</span>
                        {provisionerRole === 'principal' && <Check className="w-3 h-3 text-emerald-400" />}
                      </div>
                      <span className="text-[10px] text-slate-400 block mt-0.5">Appoints ICT Tech / Dual</span>
                    </button>

                    <div className="p-2.5 rounded-lg border border-red-500/20 bg-red-950/20 text-left opacity-70 cursor-not-allowed">
                      <div className="font-semibold text-xs text-slate-400 flex items-center justify-between">
                        <span className="line-through">ICT Technician</span>
                        <span className="text-[8px] bg-red-950 text-red-400 px-1 rounded uppercase font-bold">Restricted</span>
                      </div>
                      <span className="text-[9px] text-red-300/80 block mt-0.5">Cannot single-handedly provision</span>
                    </div>
                  </div>

                  {/* Dual Role Option: Principal holds both positions */}
                  <label className="flex items-center gap-2 pt-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isPrincipalAlsoIctTechnician}
                      onChange={e => setIsPrincipalAlsoIctTechnician(e.target.checked)}
                      className="rounded border-slate-700 text-emerald-600 focus:ring-emerald-500 bg-slate-950"
                    />
                    <span className="text-xs text-slate-200">
                      School Principal holds both positions of Principal and ICT Technician
                    </span>
                  </label>
                </div>

                {provisionerRole === 'proprietor' && (
                  <>
                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1">
                        Proprietor Full Name
                      </label>
                      <input
                        type="text"
                        value={proprietorName}
                        onChange={e => setProprietorName(e.target.value)}
                        placeholder="Enter proprietor full name"
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1">
                        Proprietor Email
                      </label>
                      <input
                        type="email"
                        value={proprietorEmail}
                        onChange={e => setProprietorEmail(e.target.value)}
                        placeholder="proprietor@institution.edu.ng"
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                      />
                    </div>
                  </>
                )}

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    Principal's Full Name {provisionerRole === 'proprietor' ? '(Appointed by Proprietor)' : ''}
                  </label>
                  <input
                    type="text"
                    value={principalName}
                    onChange={e => setPrincipalName(e.target.value)}
                    placeholder="Enter principal full name"
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    Principal Email *
                  </label>
                  <input
                    type="email"
                    value={principalEmail}
                    onChange={e => setPrincipalEmail(e.target.value)}
                    placeholder="principal@institution.edu.ng"
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    Official School Telephone *
                  </label>
                  <input
                    type="tel"
                    value={principalPhone}
                    onChange={e => setPrincipalPhone(e.target.value)}
                    placeholder="+2348012345678"
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                  />
                </div>

                {!isPrincipalAlsoIctTechnician && (
                  <>
                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1">
                        ICT / System Admin Name (Appointed Staff)
                      </label>
                      <input
                        type="text"
                        value={ictAdminName}
                        onChange={e => setIctAdminName(e.target.value)}
                        placeholder="e.g. Engr. Kayode Bello"
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-300 mb-1">
                        ICT Admin Email
                      </label>
                      <input
                        type="email"
                        value={ictAdminEmail}
                        onChange={e => setIctAdminEmail(e.target.value)}
                        placeholder="ict@school.sch.ng"
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                      />
                    </div>
                  </>
                )}

                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    Physical Campus Address
                  </label>
                  <input
                    type="text"
                    value={address}
                    onChange={e => setAddress(e.target.value)}
                    placeholder="e.g. Yaba, Lagos Mainland, Lagos"
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                  />
                </div>
              </div>
            </div>
          )}

          {/* STEP 2: Business & Pricing Model */}
          {currentStep === 2 && (
            <div className="space-y-5 animate-fadeIn">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                Choose Subscription or Lease-to-Own Business Model
              </h4>

              {/* 3 Business Model Options */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                {/* Monthly */}
                <div
                  onClick={() => setBusinessModel('monthly')}
                  className={`p-4 rounded-xl border cursor-pointer transition-all flex flex-col justify-between select-none ${
                    businessModel === 'monthly'
                      ? 'bg-slate-800/90 border-emerald-500 ring-2 ring-emerald-500/40 shadow-lg shadow-emerald-950/40'
                      : 'bg-slate-950/60 border-slate-800 hover:border-slate-700'
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <div className="p-2 rounded-lg bg-emerald-950 text-emerald-400 border border-emerald-800">
                        <CreditCard className="w-4 h-4" />
                      </div>
                      <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-slate-900 text-slate-300">
                        Recurring
                      </span>
                    </div>
                    <h5 className="text-xs font-bold text-white mb-1">Monthly Subscription</h5>
                    <p className="text-[11px] text-slate-400 leading-relaxed mb-3">
                      Flexible month-to-month license with zero lock-in, automated card or virtual account debit.
                    </p>
                  </div>
                  <div className="pt-2 border-t border-slate-800">
                    {authoritativePlan?.pricing.monthlyNgn ? (
                      <>
                        <span className="text-base font-extrabold text-emerald-400">
                          ₦{authoritativePlan.pricing.monthlyNgn.toLocaleString('en-NG')}
                        </span>
                        <span className="text-[10px] text-slate-400"> / month</span>
                      </>
                    ) : (
                      <span className="text-xs font-semibold text-amber-300">
                        Authoritative Price Book unpublished
                      </span>
                    )}
                  </div>
                </div>

                {/* Yearly */}
                <div
                  onClick={() => setBusinessModel('yearly')}
                  className={`p-4 rounded-xl border cursor-pointer transition-all flex flex-col justify-between select-none relative ${
                    businessModel === 'yearly'
                      ? 'bg-slate-800/90 border-emerald-500 ring-2 ring-emerald-500/40 shadow-lg shadow-emerald-950/40'
                      : 'bg-slate-950/60 border-slate-800 hover:border-slate-700'
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <div className="p-2 rounded-lg bg-emerald-950 text-emerald-400 border border-emerald-800">
                        <Calendar className="w-4 h-4" />
                      </div>
                      <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-700">
                        Annual Plan
                      </span>
                    </div>
                    <h5 className="text-xs font-bold text-white mb-1">Yearly Subscription</h5>
                    <p className="text-[11px] text-slate-400 leading-relaxed mb-3">
                      Prepaid annual institutional contract with priority support and free custom domain setup.
                    </p>
                  </div>
                  <div className="pt-2 border-t border-slate-800">
                    {authoritativePlan?.pricing.yearlyNgn ? (
                      <>
                        <span className="text-base font-extrabold text-emerald-400">
                          ₦{authoritativePlan.pricing.yearlyNgn.toLocaleString('en-NG')}
                        </span>
                        <span className="text-[10px] text-slate-400"> / year</span>
                      </>
                    ) : (
                      <span className="text-xs font-semibold text-amber-300">
                        Authoritative Price Book unpublished
                      </span>
                    )}
                  </div>
                </div>

                {/* Lease to Own */}
                <div
                  onClick={() => setBusinessModel('lease_to_own')}
                  className={`p-4 rounded-xl border cursor-pointer transition-all flex flex-col justify-between select-none relative ${
                    businessModel === 'lease_to_own'
                      ? 'bg-slate-800/90 border-purple-500 ring-2 ring-purple-500/40 shadow-lg shadow-purple-950/40'
                      : 'bg-slate-950/60 border-slate-800 hover:border-slate-700'
                  }`}
                >
                  <div className="absolute -top-2.5 right-3 bg-purple-500 text-white text-[9px] font-extrabold px-2 py-0.5 rounded-full shadow">
                    PERPETUAL BUYOUT
                  </div>
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <div className="p-2 rounded-lg bg-purple-950 text-purple-400 border border-purple-800">
                        <Award className="w-4 h-4" />
                      </div>
                      <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-purple-950 text-purple-300 border border-purple-700">
                        Amortization
                      </span>
                    </div>
                    <h5 className="text-xs font-bold text-white mb-1">Lease to Own</h5>
                    <p className="text-[11px] text-slate-400 leading-relaxed mb-3">
                      Monthly installments build equity toward 100% on-premise perpetual license &amp; source escrow.
                    </p>
                  </div>
                  <div className="pt-2 border-t border-slate-800">
                    {authoritativePlan?.pricing.leaseToOwnMonthlyNgn ? (
                      <>
                        <span className="text-base font-extrabold text-purple-300">
                          ₦{authoritativePlan.pricing.leaseToOwnMonthlyNgn.toLocaleString('en-NG')}
                        </span>
                        <span className="text-[10px] text-slate-400">
                          {' '}/ mo × {authoritativePlan.pricing.leaseToOwnDurationMonths ?? leaseAmortizationMonths} mo
                        </span>
                      </>
                    ) : (
                      <span className="text-xs font-semibold text-amber-300">
                        Quoted via Finance Price Book
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Specific Lease to Own Configuration */}
              {businessModel === 'lease_to_own' && (
                <div className="p-4 rounded-xl bg-purple-950/20 border border-purple-800/40 space-y-3 animate-fadeIn">
                  <div className="flex items-center gap-2 text-xs font-bold text-purple-300">
                    <Coins className="w-4 h-4 text-purple-400" />
                    <span>Lease-to-Own Contract Amortization Terms</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">Amortization Period</label>
                      <select
                        value={leaseAmortizationMonths}
                        onChange={e => setLeaseAmortizationMonths(Number(e.target.value))}
                        className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white"
                      >
                        <option value={12}>12 Months Accelerated</option>
                        <option value={24}>24 Months Standard</option>
                        <option value={36}>36 Months Extended</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">Commercial Valuation Source</label>
                      <div className="px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg font-semibold text-purple-300">
                        {authoritativePlan?.pricing.leaseToOwnMonthlyNgn
                          ? `₦${(authoritativePlan.pricing.leaseToOwnMonthlyNgn * leaseAmortizationMonths).toLocaleString('en-NG')} (${publishedCatalog?.versionCode})`
                          : 'Determined by Published Price Book'}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Student Capacity */}
              <div className="space-y-1.5">
                <div className="flex justify-between text-xs">
                  <span className="font-semibold text-slate-300">Licensed Student Capacity</span>
                  <span className="font-bold text-emerald-400">{studentCapacity.toLocaleString()} Students</span>
                </div>
                <input
                  type="range"
                  min="200"
                  max="4000"
                  step="100"
                  value={studentCapacity}
                  onChange={e => setStudentCapacity(Number(e.target.value))}
                  className="w-full accent-emerald-500 cursor-pointer"
                />
                <div className="flex justify-between text-[10px] text-slate-500">
                  <span>200 (Small Academy)</span>
                  <span>1,500 (Standard College)</span>
                  <span>4,000+ (Multi-Campus)</span>
                </div>
              </div>

              {/* Standalone Database & Infrastructure Architecture Selector */}
              <div className="space-y-2 pt-2 border-t border-slate-800">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold uppercase tracking-wider text-slate-400">
                    School Database Architecture (Zero Silent Fallback)
                  </span>
                  <span className="text-[10px] font-mono text-emerald-400">
                    Template: {AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId}@{AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion}
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                  {[
                    {
                      id: 'shared_database' as const,
                      title: 'Shared PostgreSQL 17',
                      provider: 'Supabase PostgreSQL 17 (RLS)',
                      detail: 'Tenant-isolated RLS rows on shared school cluster.'
                    },
                    {
                      id: 'dedicated_database' as const,
                      title: 'Dedicated Cloud SQL',
                      provider: 'EastForte Cloud SQL PG17',
                      detail: 'Standalone school database; never falls back to shared DB.'
                    },
                    {
                      id: 'dedicated_infrastructure' as const,
                      title: 'Dedicated Customer GCP',
                      provider: 'Customer GCP Cloud SQL PG17',
                      detail: 'Full customer-owned GCP database & runtime isolation.'
                    }
                  ].map(arch => (
                    <button
                      key={arch.id}
                      type="button"
                      onClick={() => setDeploymentArchitecture(arch.id)}
                      className={`p-3 rounded-xl border text-left transition-all ${
                        deploymentArchitecture === arch.id
                          ? 'bg-emerald-950/50 border-emerald-500 text-white'
                          : 'bg-slate-950/60 border-slate-800 text-slate-300 hover:border-slate-700'
                      }`}
                    >
                      <div className="font-bold text-xs">{arch.title}</div>
                      <div className="text-[10px] font-mono text-emerald-300 mt-0.5">{arch.provider}</div>
                      <div className="text-[10px] text-slate-400 mt-1">{arch.detail}</div>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* STEP 3: 5-Suite Commercial Licensing Model */}
          {currentStep === 3 && (
            <div className="space-y-4 animate-fadeIn">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-2">
                    <Layers className="w-4 h-4 text-emerald-400" />
                    Select Application Suites (1–5) for Provisioning
                  </h4>
                  <p className="text-[11px] text-slate-400">
                    Select any combination of the 5 canonical suites across One-Time Purchase, Lease-to-Own, or Subscription (Annual -10%, 3 Terms, or 4 Monthly Instalments/Term +5%). Continuous services are billed separately.
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    onClick={selectAllBundles}
                    className="text-[11px] font-bold text-emerald-400 hover:text-emerald-300 underline cursor-pointer"
                  >
                    Select All 5 Suites (Max Discount)
                  </button>
                  <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                    {selectedBundlesCount} of {CURRICULUM_FLOW_BUNDLES.length} Suites
                  </span>
                </div>
              </div>

              {/* Bundles Card Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {CURRICULUM_FLOW_BUNDLES.map(bundle => {
                  const isSelected = !!selectedBundles[bundle.key];
                  return (
                    <div
                      key={bundle.key}
                      onClick={() => toggleBundle(bundle.key)}
                      className={`p-4 rounded-2xl border cursor-pointer select-none transition-all flex flex-col justify-between ${
                        isSelected
                          ? 'bg-slate-800/90 border-emerald-500/80 shadow-lg shadow-emerald-950/30 ring-1 ring-emerald-500/40'
                          : 'bg-slate-950/60 border-slate-800 opacity-60 hover:opacity-85'
                      }`}
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2 mb-2">
                          <span className={`text-[10px] font-extrabold uppercase px-2.5 py-0.5 rounded-full border ${bundle.badgeColor}`}>
                            {bundle.shortName}
                          </span>
                          <div className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 ${
                            isSelected
                              ? 'bg-emerald-600 border-emerald-500 text-white'
                              : 'border-slate-700 bg-slate-900'
                          }`}>
                            {isSelected && <Check className="w-3.5 h-3.5" />}
                          </div>
                        </div>

                        <h5 className="text-xs font-black text-white mb-1">
                          {bundle.name}
                        </h5>
                        <p className="text-[11px] text-slate-300 line-clamp-2 mb-3">
                          {bundle.description}
                        </p>

                        {/* Feature bullets */}
                        <div className="space-y-1 py-2 border-t border-slate-800/80 text-[10px] text-slate-400">
                          {bundle.features.map(f => (
                            <div key={f.id} className="flex items-center gap-1.5">
                              <Check className="w-3 h-3 text-emerald-400 shrink-0" />
                              <span className="truncate">{f.name}</span>
                            </div>
                          ))}
                        </div>
                      </div>

                      <div className="pt-2 border-t border-slate-800/80 flex items-center justify-between text-[11px]">
                        <span className="text-slate-400">Commercial Rate:</span>
                        <span className="font-semibold text-slate-300">
                          {publishedCatalog?.available ? `Price Book ${publishedCatalog.versionCode}` : 'Pending Price Book Publication'}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Optional Suite Add-Ons & F15 Campus Logistics Child Capabilities */}
              {(selectedBundles.administration || selectedBundles.assessment || selectedBundles.logistics_support) && (
                <div className="p-4 rounded-2xl border border-slate-800 bg-slate-950/70 space-y-3">
                  <h5 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                    Optional Suite Features &amp; Independent F15 Logistics Capabilities
                  </h5>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                    {selectedBundles.administration && (
                      <label className="flex items-start gap-2 p-2.5 rounded-xl border border-slate-800 bg-slate-900/60 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={optionalSuiteFeatures.cf_hr}
                          onChange={e => setOptionalSuiteFeatures(prev => ({ ...prev, cf_hr: e.target.checked }))}
                          className="mt-0.5 rounded border-slate-700 bg-slate-950"
                        />
                        <span>
                          <strong className="text-white">F3: School HR &amp; Payroll (cf_hr)</strong>
                          <span className="block text-[10px] text-slate-400">Optional add-on inside Administration Suite.</span>
                        </span>
                      </label>
                    )}
                    {selectedBundles.assessment && (
                      <label className="flex items-start gap-2 p-2.5 rounded-xl border border-slate-800 bg-slate-900/60 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={optionalSuiteFeatures.secure_cbt}
                          onChange={e => setOptionalSuiteFeatures(prev => ({ ...prev, secure_cbt: e.target.checked }))}
                          className="mt-0.5 rounded border-slate-700 bg-slate-950"
                        />
                        <span>
                          <strong className="text-white">F8: Secure CBT &amp; Exam Lockdown (secure_cbt)</strong>
                          <span className="block text-[10px] text-slate-400">Optional add-on inside Assessment Suite.</span>
                        </span>
                      </label>
                    )}
                  </div>
                  {selectedBundles.logistics_support && (
                    <div className="pt-2 border-t border-slate-800 space-y-2">
                      <p className="text-[11px] text-slate-400">
                        Select F15 Campus Logistics child capabilities independently (unselected children remain disabled):
                      </p>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                        {CAMPUS_LOGISTICS_CHILD_CAPABILITIES.map(child => {
                          const isDeferred = child.operationalStatus === 'readiness_gated_deferred';
                          return (
                            <label
                              key={child.capabilityId}
                              className={`flex items-start gap-2 p-2.5 rounded-xl border ${
                                isDeferred
                                  ? 'border-amber-800/50 bg-amber-950/20 opacity-80 cursor-not-allowed'
                                  : 'border-slate-800 bg-slate-900/60 cursor-pointer'
                              }`}
                            >
                              <input
                                type="checkbox"
                                disabled={isDeferred}
                                checked={campusLogisticsCapabilities[child.capabilityId]}
                                onChange={e =>
                                  setCampusLogisticsCapabilities(prev => ({
                                    ...prev,
                                    [child.capabilityId]: e.target.checked
                                  }))
                                }
                                className="mt-0.5 rounded border-slate-700 bg-slate-950"
                              />
                              <span>
                                <strong className="text-white">{child.name}</strong>
                                {isDeferred && (
                                  <span className="ml-1.5 text-[9px] uppercase font-bold px-1.5 py-0.5 rounded bg-amber-900/60 text-amber-300">
                                    Deferred / Readiness Gated
                                  </span>
                                )}
                                <span className="block text-[10px] text-slate-400 font-mono">{child.capabilityId}</span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Authoritative Composition & Pricing Preview Card */}
              <div className="p-3.5 rounded-2xl bg-gradient-to-r from-slate-950 via-indigo-950/40 to-slate-950 border border-indigo-500/30 space-y-2">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold text-white">Authoritative Composition &amp; Commercial Catalog:</span>
                      <span className="text-[10px] font-mono text-indigo-300">{compositionPreview.compositionHash}</span>
                    </div>
                    <p className="text-[11px] text-slate-400">
                      {publishedCatalog?.available
                        ? `Bound to published Price Book ${publishedCatalog.versionCode}.`
                        : 'No published commercial price book is currently active. Finance must approve and publish NG-2026.1-DRAFT before binding subscription prices.'}
                    </p>
                  </div>

                  <div className="text-right shrink-0">
                    <p className="text-xs text-slate-400">Selected Suites</p>
                    <p className="text-base font-black text-emerald-400">
                      {selectedBundlesCount} Suite{selectedBundlesCount === 1 ? '' : 's'}
                    </p>
                  </div>
                </div>
                <div className="pt-2 border-t border-slate-800/80 text-[10px] text-slate-300 flex flex-wrap gap-x-4 gap-y-1">
                  <span>
                    <strong className="text-slate-400">Template:</strong>{' '}
                    <span className="font-mono">{compositionPreview.applicationTemplate?.templateId ?? AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId}@{compositionPreview.applicationTemplate?.templateVersion ?? AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion}</span>
                  </span>
                  <span>
                    <strong className="text-slate-400">Database:</strong>{' '}
                    <span className="font-mono">{compositionPreview.databaseArchitecture.strategy} ({compositionPreview.databaseArchitecture.provider})</span>
                  </span>
                  <span>
                    <strong className="text-slate-400">Resolved Features ({compositionPreview.resolvedInstallOrder.length}):</strong>{' '}
                    <span className="font-mono">{compositionPreview.resolvedInstallOrder.join(', ')}</span>
                  </span>
                  {compositionPreview.autoIncludedDependencies.length > 0 && (
                    <span className="text-amber-300">
                      <strong>Auto-included dependencies:</strong> {compositionPreview.autoIncludedDependencies.join(', ')}
                    </span>
                  )}
                </div>

                {/* Concurrency, Target Region & Custom Domain Requirements */}
                <div className="pt-2 border-t border-slate-800/80 grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                  <div>
                    <label className="block text-[10px] text-slate-400 mb-1">Expected Concurrent Users</label>
                    <input
                      type="number"
                      min={10}
                      max={50000}
                      value={expectedConcurrentUsers}
                      onChange={e => setExpectedConcurrentUsers(Math.max(10, Number(e.target.value) || 50))}
                      className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] text-slate-400 mb-1">Target Cloud Region</label>
                    <select
                      value={deploymentRegion}
                      onChange={e => setDeploymentRegion(e.target.value as 'europe-west1' | 'europe-west4' | 'us-central1')}
                      className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white text-xs"
                    >
                      <option value="europe-west1">europe-west1 (Belgium)</option>
                      <option value="europe-west4">europe-west4 (Netherlands)</option>
                      <option value="us-central1">us-central1 (Iowa)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] text-slate-400 mb-1">Optional Custom Domain</label>
                    <input
                      type="text"
                      value={requestedCustomDomain}
                      onChange={e => setRequestedCustomDomain(e.target.value)}
                      placeholder="portal.yourschool.edu.ng"
                      className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-white text-xs"
                    />
                  </div>
                </div>

                {/* Explicit Authenticated Customer Approval Bound to Immutable Snapshot Hash */}
                <div className="pt-2 border-t border-slate-800/80 space-y-1.5">
                  <label className="flex items-start gap-2.5 text-[11px] text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={approvedCompositionHash === compositionPreview.compositionHash}
                      onChange={e => {
                        const checked = e.target.checked;
                        setApprovedCompositionHash(checked ? (compositionPreview.compositionHash ?? null) : null);
                        setLifecycleStage(checked ? 'approved' : 'awaiting_customer_approval');
                      }}
                      className="mt-0.5 rounded border-slate-600 bg-slate-900 text-emerald-500"
                    />
                    <span>
                      <strong>Explicit Customer Configuration Approval:</strong> I approve provisioning the exact selected
                      suites, optional capabilities, and <span className="font-mono">{deploymentArchitecture}</span>{' '}
                      architecture bound to snapshot hash{' '}
                      <span className="font-mono text-indigo-300">{(compositionPreview.compositionHash ?? '').slice(0, 16)}…</span>.
                      {deploymentArchitecture !== 'shared_database' && (
                        <span className="block text-amber-300 mt-0.5">
                          Standalone dedicated infrastructure additionally requires separate internal human/PIAM approval before activation.
                        </span>
                      )}
                    </span>
                  </label>
                </div>
              </div>

              {/* Optional Question Bank & Content Provisioning Selector (Disabled by Default) */}
              <div className="p-4 rounded-2xl border border-slate-800 bg-slate-950/70 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <h5 className="text-xs font-bold text-white">
                      Optional: Question Bank &amp; Content Provisioning (school_question_bank_content_provisioning)
                    </h5>
                    <p className="text-[11px] text-slate-400">
                      Opt-in only. Disabled by default so no extra storage is allocated and no background AI usage runs unless explicitly selected.
                    </p>
                  </div>
                  <label className="flex items-center gap-2 text-xs font-semibold text-emerald-300 cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      checked={questionBankProvisioningEnabled}
                      onChange={e => setQuestionBankProvisioningEnabled(e.target.checked)}
                      className="rounded border-slate-700 bg-slate-900"
                    />
                    Enable
                  </label>
                </div>
                {questionBankProvisioningEnabled && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                    <label
                      className={`p-3 rounded-xl border text-[11px] cursor-pointer ${
                        questionBankSourceMode === 'school_owned_textbooks'
                          ? 'border-emerald-500 bg-emerald-950/30 text-emerald-100'
                          : 'border-slate-800 bg-slate-900/70 text-slate-300'
                      }`}
                    >
                      <input
                        type="radio"
                        name="provisionQbSourceMode"
                        checked={questionBankSourceMode === 'school_owned_textbooks'}
                        onChange={() => setQuestionBankSourceMode('school_owned_textbooks')}
                        className="mr-2"
                      />
                      <strong>A. School-owned textbooks &amp; materials</strong>
                      <p className="mt-1 text-[10px] text-slate-400">
                        Starter packages, bulk imports, blueprints, review &amp; optional school textbook storage (no central AI required).
                      </p>
                    </label>
                    <label
                      className={`p-3 rounded-xl border text-[11px] cursor-pointer ${
                        questionBankSourceMode === 'central_ai_textbook_bank'
                          ? 'border-indigo-500 bg-indigo-950/30 text-indigo-100'
                          : 'border-slate-800 bg-slate-900/70 text-slate-300'
                      }`}
                    >
                      <input
                        type="radio"
                        name="provisionQbSourceMode"
                        checked={questionBankSourceMode === 'central_ai_textbook_bank'}
                        onChange={() => setQuestionBankSourceMode('central_ai_textbook_bank')}
                        className="mr-2"
                      />
                      <strong>B. Central AI textbook bank</strong>
                      <p className="mt-1 text-[10px] text-slate-400">
                        Approved central textbooks via Gemini into school PostgreSQL bank (pending review, AI entitlement caps enforced).
                      </p>
                    </label>
                  </div>
                )}
              </div>

              {/* Central SMS & WhatsApp Communication Gateway Toggle & Policy */}
              <div className="p-4 rounded-2xl border border-slate-800 bg-slate-950/70 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <h5 className="text-xs font-bold text-white">SMS & WhatsApp Communication Gateway (central_messaging)</h5>
                    <p className="text-[11px] text-slate-400">
                      Enables OTP/MFA authentication, parent/guardian alerts, and emergency broadcasts via central CMAG without exposing provider API keys.
                    </p>
                  </div>
                  <label className="flex items-center gap-2 text-xs font-semibold text-emerald-300 cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      checked={enabledFeatures.whatsapp_sms_broadcast}
                      onChange={e => setEnabledFeatures(prev => ({ ...prev, whatsapp_sms_broadcast: e.target.checked }))}
                      className="rounded border-slate-700 text-emerald-600 bg-slate-950"
                    />
                    <span>{enabledFeatures.whatsapp_sms_broadcast ? 'Enabled' : 'Disabled'}</span>
                  </label>
                </div>

                {enabledFeatures.whatsapp_sms_broadcast && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-slate-800 text-xs">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">OTP / MFA Channel Policy</label>
                      <select
                        value={messagingAuthPolicy}
                        onChange={e => setMessagingAuthPolicy(e.target.value as typeof messagingAuthPolicy)}
                        className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-2 text-white"
                      >
                        <option value="sms_only">SMS Only</option>
                        <option value="whatsapp_only">WhatsApp Only</option>
                        <option value="sms_then_whatsapp">SMS then WhatsApp</option>
                        <option value="whatsapp_then_sms">WhatsApp then SMS</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">SMS Sender ID (3–11 chars)</label>
                      <input
                        type="text"
                        maxLength={11}
                        value={smsSenderId}
                        onChange={e => setSmsSenderId(e.target.value)}
                        placeholder="CurricFlow"
                        className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-2 text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">WhatsApp Sender (E.164 optional)</label>
                      <input
                        type="text"
                        value={whatsappNumber}
                        onChange={e => setWhatsappNumber(e.target.value)}
                        placeholder="+2348000000000"
                        className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-2 text-white"
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* 5 Independent Reusable School Feature Modules */}
              <ReusableFeaturesProvisioningPanel
                mode="selection"
                selectedFeatures={selectedReusableFeatures}
                onToggleFeature={(fid, next) =>
                  setEnabledFeatures(prev => ({ ...prev, [fid]: next }))
                }
              />
            </div>
          )}

          {/* STEP 4: Provisioning & Credentials Generation */}
          {currentStep === 4 && (
            <div className="space-y-5 animate-fadeIn">
              {isProvisioning ? (
                <div className="p-6 rounded-2xl bg-slate-950 border border-slate-800 space-y-4 text-center">
                  <div className="w-12 h-12 mx-auto rounded-full bg-emerald-950 border border-emerald-500/50 flex items-center justify-center text-emerald-400 animate-spin">
                    <Cpu className="w-6 h-6" />
                  </div>
                  <div>
                    <h4 className="text-sm font-bold text-white">
                      Provisioning Isolated Cloud Instance...
                    </h4>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Generating credentials, dedicated schema, and container routes for {schoolName}
                    </p>
                  </div>

                  {/* Provisioning Terminal Output */}
                  <div className="text-left font-mono text-[11px] bg-slate-900/90 border border-slate-800 p-3.5 rounded-xl space-y-1.5 text-emerald-400 max-h-48 overflow-y-auto">
                    {provisioningLogs.map((log, idx) => (
                      <div key={idx} className="flex items-center gap-2">
                        <span>{log}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : provisioningError ? (
                <div className="space-y-4">
                  <div role="alert" className="p-4 rounded-xl bg-rose-950/40 border border-rose-500/40 flex items-start gap-3">
                    <AlertTriangle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <h4 className="text-sm font-bold text-white">Provisioning Request Rejected</h4>
                      <p className="text-xs text-rose-200">{provisioningError}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setCurrentStep(3)}
                    className="px-4 py-2 rounded-xl border border-slate-700 text-xs font-semibold text-slate-200 hover:bg-slate-800"
                  >
                    Return to Configuration
                  </button>
                </div>
              ) : createdTenant && provisioningConfirmation ? (
                <div className="space-y-4">
                  {/* Honest 9-Stage Provisioning Lifecycle Tracker */}
                  <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] uppercase tracking-wider font-bold text-slate-400">
                        Authoritative Provisioning Lifecycle State
                      </span>
                      <span className="text-[11px] font-mono font-bold text-amber-300">
                        {lifecycleStage}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5 text-[10px]">
                      {(
                        [
                          ['draft_configuration', 'Draft'],
                          ['readiness_evaluation', 'Readiness'],
                          ['awaiting_customer_approval', 'Customer Approval'],
                          ['awaiting_internal_approval', 'Internal PIAM'],
                          ['approved', 'Approved'],
                          ['provisioning_in_progress', 'Provisioning'],
                          ['verification_in_progress', 'Verifying'],
                          ['provisioning_failed', 'Failed'],
                          ['provisioned_and_activated', 'Activated']
                        ] as const
                      ).map(([stageId, label]) => (
                        <div
                          key={stageId}
                          className={`px-2 py-1 rounded border text-center font-medium ${
                            lifecycleStage === stageId
                              ? stageId === 'provisioned_and_activated'
                                ? 'bg-emerald-950 border-emerald-500 text-emerald-300'
                                : stageId === 'provisioning_failed'
                                  ? 'bg-rose-950 border-rose-500 text-rose-300'
                                  : 'bg-amber-950/70 border-amber-500 text-amber-200'
                              : 'bg-slate-900/60 border-slate-800 text-slate-500'
                          }`}
                        >
                          {label}
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="p-4 rounded-xl bg-emerald-950/40 border border-emerald-500/40 flex items-center gap-3">
                    <div className="p-2 rounded-lg bg-emerald-900/80 text-emerald-300">
                      <CheckCircle2 className="w-6 h-6" />
                    </div>
                    <div>
                      <h4 className="text-sm font-bold text-white">
                        {lifecycleStage === 'provisioned_and_activated'
                          ? 'Provisioned and Activated'
                          : lifecycleStage === 'awaiting_internal_approval'
                            ? 'Recorded — Awaiting Independent Internal/PIAM Approval'
                            : `Provisioning Recorded — Verification Pending (${provisioningConfirmation.provisioningStatus})`}
                      </h4>
                      <p className="text-xs text-emerald-300/90">
                        {createdTenant.schoolName} operation {provisioningConfirmation.operationId} is persisted on the backend. School activation completes only after all mandatory verification gates pass.
                      </p>
                    </div>
                  </div>

                  {/* Authoritative Backend Provisioning Metadata */}
                  <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-3 font-mono text-xs">
                    <div>
                      <span className="text-[10px] uppercase font-bold text-slate-500">Tenant ID</span>
                      <div className="flex items-center justify-between text-emerald-400 mt-0.5">
                        <span>{provisioningConfirmation.tenantId}</span>
                        <button
                          type="button"
                          onClick={() => copyToClipboard(provisioningConfirmation.tenantId, 'tenantId')}
                          className="text-slate-400 hover:text-white p-1"
                        >
                          {copiedKey === 'tenantId' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                    </div>

                    <div>
                      <span className="text-[10px] uppercase font-bold text-slate-500">Application Instance ID</span>
                      <div className="flex items-center justify-between text-sky-300 mt-0.5">
                        <span>{provisioningConfirmation.instanceId}</span>
                        <button
                          type="button"
                          onClick={() => copyToClipboard(provisioningConfirmation.instanceId, 'instanceId')}
                          className="text-slate-400 hover:text-white p-1"
                        >
                          {copiedKey === 'instanceId' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                    </div>

                    <div>
                      <span className="text-[10px] uppercase font-bold text-slate-500">Administrator Invitation Status</span>
                      <div className="text-amber-300 mt-0.5">
                        Delivery: {provisioningConfirmation.invitationDeliveryStatus} · Activation: {provisioningConfirmation.administratorActivationStatus}
                      </div>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </div>

        {/* Footer Navigation Controls */}
        <div className="px-6 py-4 border-t border-slate-800 bg-slate-950/90 flex items-center justify-between">
          {currentStep > 1 && currentStep < 4 && (
            <button
              onClick={() => setCurrentStep((prev) => (prev - 1) as typeof currentStep)}
              className="px-4 py-2 rounded-xl text-xs text-slate-300 hover:bg-slate-800 flex items-center gap-1.5 transition-colors"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back</span>
            </button>
          )}

          {currentStep === 1 && (
            <button
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-xs text-slate-400 hover:text-white"
            >
              Cancel
            </button>
          )}

          {currentStep < 3 && (
            <div className="ml-auto flex items-center gap-3">
              {stepError && <span role="alert" className="text-xs text-rose-400">{stepError}</span>}
              <button
                onClick={() => {
                  if (!schoolName.trim()) {
                    setStepError('Please enter the school name first.');
                    return;
                  }
                  setStepError('');
                  setCurrentStep((prev) => (prev + 1) as typeof currentStep);
                }}
                className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold shadow-lg shadow-emerald-950/50 flex items-center gap-2 transition-all"
              >
                <span>Continue</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {currentStep === 3 && (
            <button
              onClick={handleStartProvisioning}
              disabled={approvedCompositionHash !== compositionPreview.compositionHash}
              title={
                approvedCompositionHash !== compositionPreview.compositionHash
                  ? 'Confirm explicit customer configuration approval above before submitting.'
                  : 'Submit approved multi-suite provisioning request'
              }
              className={`ml-auto px-5 py-2.5 rounded-xl text-white text-xs font-bold shadow-lg flex items-center gap-2 transition-all ${
                approvedCompositionHash === compositionPreview.compositionHash
                  ? 'bg-emerald-600 hover:bg-emerald-500 shadow-emerald-950/50'
                  : 'bg-slate-700 text-slate-400 cursor-not-allowed'
              }`}
            >
              <Sparkles className="w-4 h-4" />
              <span>Provision School Instance</span>
            </button>
          )}

          {currentStep === 4 && !isProvisioning && createdTenant && (
            <button
              onClick={onClose}
              className="ml-auto px-6 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold shadow-lg shadow-emerald-950/50 transition-all"
            >
              Finish & Return to Master Console
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export { ProvisionSchoolModal as CloneSchoolModal };
