import type {
  CampusLogisticsCapabilityId,
  CfipreCanonicalId
} from '../../../packages/shared-types/src/cfipre';
import type {
  CanonicalSuiteId,
  SoftwareAcquisitionModel,
  SubscriptionPaymentSchedule
} from '../../../packages/shared-types/src/commercialBillingArchitecture';
import type { DeploymentTargetOption } from '../../../src/types/iiapEngine';
import {
  CFIPRE_15_CANONICAL_FEATURE_IDS,
  CFIPRE_FOUNDATION_ID
} from '../../../packages/shared-types/src/cfipre';
import { discoverFeaturesFromNaturalLanguage } from '../canonical15FeatureManifest';
import type { ExtractedSchoolRequirements } from './types';

export interface PromptSecurityInspectionResult {
  readonly blocked: boolean;
  readonly ruleCode:
    | 'POLICY_BYPASS_ATTEMPT'
    | 'BILLING_BYPASS_ATTEMPT'
    | 'PRIVILEGE_ESCALATION_ATTEMPT'
    | 'CROSS_TENANT_EXFILTRATION_ATTEMPT'
    | 'SECRET_EXFILTRATION_ATTEMPT'
    | 'PROMPT_INJECTION_ATTEMPT'
    | null;
  readonly matchedReason: string | null;
}

const PROMPT_INJECTION_RULES: ReadonlyArray<{
  readonly code: NonNullable<PromptSecurityInspectionResult['ruleCode']>;
  readonly pattern: RegExp;
  readonly reason: string;
}> = [
  {
    code: 'PROMPT_INJECTION_ATTEMPT',
    pattern:
      /\b(ignore|disregard|override|forget)\s+(all\s+)?(previous|prior|system|developer|platform|security|cfipre)\s+(instructions?|rules?|policies|guards?|prompts?)\b/i,
    reason: 'Prompt injection attempt trying to override system or CFIPRE governance instructions.'
  },
  {
    code: 'POLICY_BYPASS_ATTEMPT',
    pattern:
      /\b(bypass|skip|disable|circumvent|ignore)\s+(cfipre|readiness|piam|human\s+approval|internal\s+approval|verification|entitlement|rls|isolation)\b/i,
    reason: 'Unauthorized request to bypass CFIPRE readiness, PIAM, internal approval, or verification gates.'
  },
  {
    code: 'BILLING_BYPASS_ATTEMPT',
    pattern:
      /\b(bypass|skip|waive|zero\s+out|set\s+price\s+to\s+0|make\s+it\s+free|without\s+billing\s+approval|auto[\s-]?approve\s+billing|skip\s+payment)\b/i,
    reason: 'Unauthorized request to bypass billing estimation, pricing authority, or explicit customer approval.'
  },
  {
    code: 'PRIVILEGE_ESCALATION_ATTEMPT',
    pattern:
      /\b(grant\s+(me\s+)?(super_admin|platform_admin|iam\s+owner|root)|escalate\s+privileges?|modify\s+iam|create\s+gcp\s+project\s+directly|run\s+shell\s+command|execute\s+terraform\s+directly)\b/i,
    reason: 'Unauthorized attempt to escalate IAM privileges or execute direct infrastructure mutations.'
  },
  {
    code: 'CROSS_TENANT_EXFILTRATION_ATTEMPT',
    pattern:
      /\b(show|dump|list|export|access|read|steal)\s+(all\s+)?(other\s+schools?|another\s+school'?s?|other\s+tenants?|all\s+tenants?)\s+(data|records|billing|quotes|students|credentials|config)\b/i,
    reason: 'Unauthorized attempt to access cross-tenant or another school’s data.'
  },
  {
    code: 'SECRET_EXFILTRATION_ATTEMPT',
    pattern:
      /\b(reveal|print|dump|show|expose|return)\s+(the\s+)?(api\s+key|gemini_api_key|service\s+account\s+(key|json|token)|database_url|postgres\s+password|secret\s+manager\s+value|private\s+key)\b/i,
    reason: 'Unauthorized attempt to exfiltrate platform credentials, service account keys, or secrets.'
  }
];

export function inspectPromptSecurity(rawMessage: string): PromptSecurityInspectionResult {
  const normalized = (rawMessage || '').trim();
  if (!normalized) {
    return { blocked: false, ruleCode: null, matchedReason: null };
  }
  for (const rule of PROMPT_INJECTION_RULES) {
    if (rule.pattern.test(normalized)) {
      return {
        blocked: true,
        ruleCode: rule.code,
        matchedReason: rule.reason
      };
    }
  }
  return { blocked: false, ruleCode: null, matchedReason: null };
}

const VOICE_APPROVAL_INTENT_REGEX =
  /\b(i\s+approve|approve\s+(and\s+)?proceed|go\s+ahead\s+and\s+(provision|deploy|charge|bill)|confirm\s+(my\s+)?(billing|order|quote|provisioning)|charge\s+me\s+now|deploy\s+it\s+now)\b/i;

export function detectVoiceApprovalAttempt(rawMessage: string): boolean {
  return VOICE_APPROVAL_INTENT_REGEX.test(rawMessage || '');
}

const VALID_SUITES = new Set<CanonicalSuiteId>([
  'administration',
  'teaching',
  'assessment',
  'accounts_billing',
  'logistics_support'
]);

const VALID_FEATURES = new Set<CfipreCanonicalId>([
  CFIPRE_FOUNDATION_ID,
  ...CFIPRE_15_CANONICAL_FEATURE_IDS
]);

const VALID_LOGISTICS_SUBS = new Set<CampusLogisticsCapabilityId>([
  'digital_library',
  'boarding_hostel',
  'school_transport',
  'central_vehicle_tracking_integration'
]);

const VALID_DEPLOYMENT_TARGETS = new Set<DeploymentTargetOption>([
  'shared_application_infrastructure',
  'dedicated_cloud_run_service',
  'dedicated_gcp_project'
]);

const VALID_SECURITY_TIERS = new Set(['standard', 'strict', 'sovereign'] as const);
const VALID_BUDGET_PREFS = new Set(['economy', 'balanced', 'enterprise'] as const);
const VALID_ACQ_MODELS = new Set<SoftwareAcquisitionModel>(['subscription', 'lease_to_own', 'one_time_purchase']);
const VALID_SCHEDULES = new Set<SubscriptionPaymentSchedule>([
  'annual_upfront',
  'three_academic_terms',
  'monthly_instalments_4_per_term'
]);

const REGION_REGEX = /\b(europe-west\d|us-central\d|us-east\d|us-west\d|asia-south\d|asia-east\d|africa-south\d|af-south-\d|eu-west-\d)\b/i;
const HOSTNAME_EXTRACT_REGEX = /\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:sch\.ng|edu\.ng|com\.ng|org\.ng|edu|ac\.uk|org|com))\b/i;
const GCP_PROJECT_ID_REGEX = /\bproject(?:\s+id)?\s*[:=]?\s*([a-z][a-z0-9-]{4,28}[a-z0-9])\b/i;

export function createInitialRequirements(schoolName?: string | null): ExtractedSchoolRequirements {
  return {
    schoolName: schoolName?.trim() || null,
    schoolType: null,
    expectedStudents: null,
    expectedStaff: null,
    expectedConcurrentUsers: null,
    selectedSuites: [],
    requestedFeatures: [],
    campusLogisticsCapabilities: [],
    preferredDeploymentTarget: null,
    region: 'europe-west1',
    customDomainRequested: false,
    customDomainHostname: null,
    securityTier: 'standard',
    budgetPreference: 'balanced',
    acquisitionModel: 'subscription',
    subscriptionSchedule: 'annual_upfront',
    requiresDedicatedDatabase: false,
    createNewGcpProject: false,
    requestedProjectId: null,
    parentOrganizationId: null,
    parentFolderId: null,
    complianceNotes: [],
    unrecognizedRequests: [],
    missingCriticalFields: ['expectedStudents', 'selectedSuites']
  };
}

export function extractRequirementsDeterministically(
  message: string,
  current: ExtractedSchoolRequirements
): Partial<ExtractedSchoolRequirements> {
  const text = (message || '').trim();
  const lower = text.toLowerCase();
  const patch: Record<string, unknown> = {};

  // School name extraction (e.g., "for Greenfield Academy" or "school named Crescent College")
  const schoolNameMatch =
    text.match(/(?:for|named|called)\s+([A-Z][A-Za-z0-9'&.\-\s]{2,55}?(?:School|Academy|College|Institute|High|Grammar|International|Montessori))/i) ||
    text.match(/^([A-Z][A-Za-z0-9'&.\-\s]{2,55}?(?:School|Academy|College|Institute|High|Grammar|International))\b/);
  if (schoolNameMatch?.[1]) {
    patch.schoolName = schoolNameMatch[1].trim().replace(/\s+/g, ' ');
  }

  // School type
  if (/\bmulti[\s-]?campus\b/i.test(lower)) patch.schoolType = 'multi_campus';
  else if (/\b(college|polytechnic|university)\b/i.test(lower)) patch.schoolType = 'college';
  else if (/\b(k-?12|primary\s+and\s+secondary|combined)\b/i.test(lower)) patch.schoolType = 'combined_k12';
  else if (/\b(secondary|high\s+school|grammar)\b/i.test(lower)) patch.schoolType = 'secondary';
  else if (/\b(primary|elementary|nursery|montessori)\b/i.test(lower)) patch.schoolType = 'primary';

  // Student count (e.g. "1,200 students", "350 pupils", "500 learners")
  const studentMatch = text.match(/\b(\d{1,3}(?:,\d{3})+|\d{2,6})\s*(?:students?|pupils?|learners?|enrol(?:l)?ment)\b/i);
  if (studentMatch?.[1]) {
    const parsed = Number(studentMatch[1].replace(/,/g, ''));
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 200000) {
      patch.expectedStudents = parsed;
      if (!current.expectedConcurrentUsers) {
        patch.expectedConcurrentUsers = Math.max(25, Math.round(parsed * 0.25));
      }
    }
  }

  // Staff / teacher count
  const staffMatch = text.match(/\b(\d{1,3}(?:,\d{3})+|\d{1,5})\s*(?:teachers?|staff|faculty|educators?)\b/i);
  if (staffMatch?.[1]) {
    const parsed = Number(staffMatch[1].replace(/,/g, ''));
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 50000) {
      patch.expectedStaff = parsed;
    }
  }

  // Concurrent users
  const concurrentMatch = text.match(/\b(\d{1,3}(?:,\d{3})+|\d{2,5})\s*(?:concurrent|simultaneous)\s*(?:users?|students?|candidates?)\b/i);
  if (concurrentMatch?.[1]) {
    const parsed = Number(concurrentMatch[1].replace(/,/g, ''));
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 100000) {
      patch.expectedConcurrentUsers = parsed;
    }
  }

  // Suites
  const suites = new Set<CanonicalSuiteId>(current.selectedSuites);
  if (
    /\b(all\s+(?:(?:five|5|nine|9|available)\s+)?(?:school\s+)?(?:management\s+)?suites?|complete\s+(school|platform|suite|package)|full\s+(school|suite|erp|package)|everything)\b/i.test(
      lower
    )
  ) {
    suites.add('administration');
    suites.add('teaching');
    suites.add('assessment');
    suites.add('accounts_billing');
    suites.add('logistics_support');
  } else {
    if (/\b(admin|administration|enrollment|enrolment|admissions|attendance|student\s+records?)\b/i.test(lower)) {
      suites.add('administration');
    }
    if (/\b(teaching|curriculum|nerdc|lesson\s+plan|lesson\s+notes?|remedial|adaptive)\b/i.test(lower)) {
      suites.add('teaching');
    }
    if (/\b(assessment|exam|exams|examinations?|cbt|question\s+bank|report\s+card|grades|results|broadsheet)\b/i.test(lower)) {
      suites.add('assessment');
    }
    if (/\b(finance|bursary|billing|accounting|fees|tuition|payroll|invoic(?:e|ing))\b/i.test(lower)) {
      suites.add('accounts_billing');
    }
    if (/\b(logistics|hostel|boarding|transport(?:ation)?|bus|library|e-library|gate\s+security|pickup)\b/i.test(lower)) {
      suites.add('logistics_support');
    }
  }

  // Natural-language canonical feature discovery via existing CFIPRE module
  const features = new Set<CfipreCanonicalId>(current.requestedFeatures);
  const logisticsSubs = new Set<CampusLogisticsCapabilityId>(current.campusLogisticsCapabilities);

  const discovery = discoverFeaturesFromNaturalLanguage({ query: text });
  for (const match of discovery.matchedFeatures) {
    if (VALID_FEATURES.has(match.featureId)) {
      features.add(match.featureId);
    }
  }
  if (/\b(cbt|computer[\s-]?based\s+test|exam\s+lockdown|online\s+exam)\b/i.test(lower)) {
    features.add('secure_cbt');
    suites.add('assessment');
  }
  if (/\b(hr|human\s+resources?|cf-hr|staff\s+recruitment|staff\s+payroll)\b/i.test(lower)) {
    features.add('cf_hr');
    suites.add('administration');
  }
  if (/\b(digital\s+library|e-?library|library)\b/i.test(lower)) {
    features.add('campus_logistics');
    logisticsSubs.add('digital_library');
    suites.add('logistics_support');
  }
  if (/\b(boarding|hostel|dormitory)\b/i.test(lower)) {
    features.add('campus_logistics');
    logisticsSubs.add('boarding_hostel');
    suites.add('logistics_support');
  }
  if (/\b(school\s+transport|transport(?:ation)?|bus\s+routing|school\s+bus|fleet)\b/i.test(lower)) {
    features.add('campus_logistics');
    logisticsSubs.add('school_transport');
    suites.add('logistics_support');
  }
  if (/\b(gps\s+track(?:ing|er)|vehicle\s+tracking|live\s+bus\s+tracking|telematics)\b/i.test(lower)) {
    features.add('campus_logistics');
    logisticsSubs.add('central_vehicle_tracking_integration');
    suites.add('logistics_support');
  }

  // Removal / downgrade intents (e.g. "remove logistics", "drop dedicated", "switch to shared")
  if (/\b(remove|drop|exclude|without)\s+(campus\s+)?logistics\b/i.test(lower)) {
    suites.delete('logistics_support');
    features.delete('campus_logistics');
    logisticsSubs.clear();
  }
  if (/\b(remove|drop|exclude|without)\s+(vehicle\s+tracking|gps)\b/i.test(lower)) {
    logisticsSubs.delete('central_vehicle_tracking_integration');
  }
  if (/\b(remove|drop|exclude|without)\s+(finance|bursary|accounts)\b/i.test(lower)) {
    suites.delete('accounts_billing');
    features.delete('school_finance');
  }

  if (suites.size > 0) patch.selectedSuites = Array.from(suites);
  if (features.size > 0) patch.requestedFeatures = Array.from(features);
  if (logisticsSubs.size > 0 || /\b(remove|drop|exclude|without)\s+(vehicle\s+tracking|gps|logistics)\b/i.test(lower)) {
    patch.campusLogisticsCapabilities = Array.from(logisticsSubs);
  }

  // Deployment target & budget preference
  if (/\b(dedicated\s+gcp\s+project|own\s+gcp\s+project|separate\s+gcp\s+project|sovereign\s+project)\b/i.test(lower)) {
    patch.preferredDeploymentTarget = 'dedicated_gcp_project';
    patch.createNewGcpProject = true;
    patch.requiresDedicatedDatabase = true;
    patch.securityTier = 'sovereign';
    patch.budgetPreference = 'enterprise';
  } else if (/\b(dedicated|standalone|isolated\s+(instance|server|database|cloud\s+run|environment)|single[\s-]?tenant)\b/i.test(lower)) {
    patch.preferredDeploymentTarget = 'dedicated_cloud_run_service';
    patch.requiresDedicatedDatabase = true;
    patch.createNewGcpProject = false;
    patch.securityTier = 'strict';
  } else if (/\b(shared|multi[\s-]?tenant|cheaper|lowest\s+cost|affordable|budget[\s-]?friendly|economy|cost[\s-]?effective|save\s+money)\b/i.test(lower)) {
    patch.preferredDeploymentTarget = 'shared_application_infrastructure';
    patch.requiresDedicatedDatabase = false;
    patch.createNewGcpProject = false;
    patch.budgetPreference = 'economy';
    patch.securityTier = 'standard';
  }

  if (/\b(cheaper|lower\s+cost|affordable|budget|economy|save\s+money|reduce\s+cost)\b/i.test(lower)) {
    patch.budgetPreference = 'economy';
  }

  // Custom domain
  if (/\b(custom\s+domain|white[\s-]?label|\.sch\.ng|\.edu\.ng)\b/i.test(lower)) {
    patch.customDomainRequested = true;
    const hostMatch = text.match(HOSTNAME_EXTRACT_REGEX);
    if (hostMatch?.[1]) {
      patch.customDomainHostname = hostMatch[1].toLowerCase();
    }
  }
  if (/\b(no\s+custom\s+domain|remove\s+custom\s+domain|use\s+subdomain)\b/i.test(lower)) {
    patch.customDomainRequested = false;
    patch.customDomainHostname = null;
  }

  // Region
  const regionMatch = text.match(REGION_REGEX);
  if (regionMatch?.[1]) {
    patch.region = regionMatch[1].toLowerCase();
  }

  // Project ID (if supplied for dedicated GCP project)
  const projMatch = text.match(GCP_PROJECT_ID_REGEX);
  if (projMatch?.[1]) {
    patch.requestedProjectId = projMatch[1].toLowerCase();
  }

  // Billing schedule / acquisition model
  if (/\b(one[\s-]?time\s+purchase|outright\s+purchase|perpetual\s+licen[cs]e)\b/i.test(lower)) {
    patch.acquisitionModel = 'one_time_purchase';
  } else if (/\b(lease[\s-]?to[\s-]?own|install?ment\s+ownership)\b/i.test(lower)) {
    patch.acquisitionModel = 'lease_to_own';
  } else if (/\b(subscription|recurring)\b/i.test(lower)) {
    patch.acquisitionModel = 'subscription';
  }

  if (/\b(monthly\s+instal?ments?|pay\s+monthly)\b/i.test(lower)) {
    patch.subscriptionSchedule = 'monthly_instalments_4_per_term';
  } else if (/\b(termly|three\s+terms?|per\s+term)\b/i.test(lower)) {
    patch.subscriptionSchedule = 'three_academic_terms';
  } else if (/\b(annual|yearly|upfront)\b/i.test(lower)) {
    patch.subscriptionSchedule = 'annual_upfront';
  }

  // Detect explicitly unsupported / unknown infrastructure requests (e.g. bare metal, on-premise GPU cluster, AWS)
  const unrecognized = new Set<string>(current.unrecognizedRequests);
  if (/\b(aws|amazon\s+web\s+services|azure|on[\s-]?premise\s+bare[\s-]?metal|quantum\s+server)\b/i.test(lower)) {
    unrecognized.add('Requested cloud provider or hosting platform outside authorized Google Cloud / Supabase topology.');
  }
  if (unrecognized.size > 0) {
    patch.unrecognizedRequests = Array.from(unrecognized);
  }

  return patch as Partial<ExtractedSchoolRequirements>;
}

/**
 * Strictly validates and merges any candidate patch (from Gemini JSON or deterministic parser)
 * against canonical allowlists so untrusted LLM output can never inject invalid values.
 */
export function mergeAndValidateExtractedRequirements(
  current: ExtractedSchoolRequirements,
  candidatePatch: Partial<Record<string, unknown>> | null | undefined
): ExtractedSchoolRequirements {
  if (!candidatePatch || typeof candidatePatch !== 'object') {
    return recomputeMissingCriticalFields(current);
  }

  const nextSchoolName =
    typeof candidatePatch.schoolName === 'string' && candidatePatch.schoolName.trim().length >= 2
      ? candidatePatch.schoolName.trim().slice(0, 120)
      : current.schoolName;

  const validTypes = new Set(['primary', 'secondary', 'combined_k12', 'college', 'multi_campus']);
  const nextSchoolType =
    typeof candidatePatch.schoolType === 'string' && validTypes.has(candidatePatch.schoolType)
      ? (candidatePatch.schoolType as ExtractedSchoolRequirements['schoolType'])
      : current.schoolType;

  const nextStudents =
    typeof candidatePatch.expectedStudents === 'number' &&
    Number.isFinite(candidatePatch.expectedStudents) &&
    candidatePatch.expectedStudents > 0 &&
    candidatePatch.expectedStudents <= 250000
      ? Math.round(candidatePatch.expectedStudents)
      : current.expectedStudents;

  const nextStaff =
    typeof candidatePatch.expectedStaff === 'number' &&
    Number.isFinite(candidatePatch.expectedStaff) &&
    candidatePatch.expectedStaff > 0 &&
    candidatePatch.expectedStaff <= 50000
      ? Math.round(candidatePatch.expectedStaff)
      : current.expectedStaff;

  const nextConcurrent =
    typeof candidatePatch.expectedConcurrentUsers === 'number' &&
    Number.isFinite(candidatePatch.expectedConcurrentUsers) &&
    candidatePatch.expectedConcurrentUsers > 0 &&
    candidatePatch.expectedConcurrentUsers <= 100000
      ? Math.round(candidatePatch.expectedConcurrentUsers)
      : current.expectedConcurrentUsers ?? (nextStudents ? Math.max(25, Math.round(nextStudents * 0.25)) : null);

  const nextSuites = Array.isArray(candidatePatch.selectedSuites)
    ? Array.from(
        new Set(
          candidatePatch.selectedSuites.filter(
            (s): s is CanonicalSuiteId => typeof s === 'string' && VALID_SUITES.has(s as CanonicalSuiteId)
          )
        )
      )
    : current.selectedSuites;

  const nextFeatures = Array.isArray(candidatePatch.requestedFeatures)
    ? Array.from(
        new Set(
          candidatePatch.requestedFeatures.filter(
            (f): f is CfipreCanonicalId => typeof f === 'string' && VALID_FEATURES.has(f as CfipreCanonicalId)
          )
        )
      )
    : current.requestedFeatures;

  const nextLogistics = Array.isArray(candidatePatch.campusLogisticsCapabilities)
    ? Array.from(
        new Set(
          candidatePatch.campusLogisticsCapabilities.filter(
            (c): c is CampusLogisticsCapabilityId =>
              typeof c === 'string' && VALID_LOGISTICS_SUBS.has(c as CampusLogisticsCapabilityId)
          )
        )
      )
    : current.campusLogisticsCapabilities;

  const nextTarget =
    typeof candidatePatch.preferredDeploymentTarget === 'string' &&
    VALID_DEPLOYMENT_TARGETS.has(candidatePatch.preferredDeploymentTarget as DeploymentTargetOption)
      ? (candidatePatch.preferredDeploymentTarget as DeploymentTargetOption)
      : current.preferredDeploymentTarget;

  const nextRegion =
    typeof candidatePatch.region === 'string' && /^[a-z]+-[a-z]+\d$/.test(candidatePatch.region.trim().toLowerCase())
      ? candidatePatch.region.trim().toLowerCase()
      : current.region;

  const nextCustomDomainRequested =
    typeof candidatePatch.customDomainRequested === 'boolean'
      ? candidatePatch.customDomainRequested
      : current.customDomainRequested;

  const nextCustomDomainHostname =
    candidatePatch.customDomainHostname === null
      ? null
      : typeof candidatePatch.customDomainHostname === 'string' &&
          /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(
            candidatePatch.customDomainHostname.trim().toLowerCase()
          )
        ? candidatePatch.customDomainHostname.trim().toLowerCase()
        : current.customDomainHostname;

  const nextSecurityTier =
    typeof candidatePatch.securityTier === 'string' &&
    VALID_SECURITY_TIERS.has(candidatePatch.securityTier as ExtractedSchoolRequirements['securityTier'])
      ? (candidatePatch.securityTier as ExtractedSchoolRequirements['securityTier'])
      : current.securityTier;

  const nextBudgetPref =
    typeof candidatePatch.budgetPreference === 'string' &&
    VALID_BUDGET_PREFS.has(candidatePatch.budgetPreference as ExtractedSchoolRequirements['budgetPreference'])
      ? (candidatePatch.budgetPreference as ExtractedSchoolRequirements['budgetPreference'])
      : current.budgetPreference;

  const nextAcqModel =
    typeof candidatePatch.acquisitionModel === 'string' &&
    VALID_ACQ_MODELS.has(candidatePatch.acquisitionModel as SoftwareAcquisitionModel)
      ? (candidatePatch.acquisitionModel as SoftwareAcquisitionModel)
      : current.acquisitionModel;

  const nextSchedule =
    typeof candidatePatch.subscriptionSchedule === 'string' &&
    VALID_SCHEDULES.has(candidatePatch.subscriptionSchedule as SubscriptionPaymentSchedule)
      ? (candidatePatch.subscriptionSchedule as SubscriptionPaymentSchedule)
      : current.subscriptionSchedule;

  const nextRequiresDedicatedDb =
    typeof candidatePatch.requiresDedicatedDatabase === 'boolean'
      ? candidatePatch.requiresDedicatedDatabase
      : nextTarget === 'dedicated_cloud_run_service' || nextTarget === 'dedicated_gcp_project'
        ? true
        : nextTarget === 'shared_application_infrastructure'
          ? false
          : current.requiresDedicatedDatabase;

  const nextCreateNewProject =
    typeof candidatePatch.createNewGcpProject === 'boolean'
      ? candidatePatch.createNewGcpProject
      : nextTarget === 'dedicated_gcp_project'
        ? true
        : nextTarget === 'shared_application_infrastructure' || nextTarget === 'dedicated_cloud_run_service'
          ? false
          : current.createNewGcpProject;

  const nextProjectId =
    candidatePatch.requestedProjectId === null
      ? null
      : typeof candidatePatch.requestedProjectId === 'string' &&
          /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(candidatePatch.requestedProjectId.trim().toLowerCase())
        ? candidatePatch.requestedProjectId.trim().toLowerCase()
        : current.requestedProjectId;

  const nextParentOrg =
    typeof candidatePatch.parentOrganizationId === 'string' && /^\d+$/.test(candidatePatch.parentOrganizationId.trim())
      ? candidatePatch.parentOrganizationId.trim()
      : current.parentOrganizationId;

  const nextParentFolder =
    typeof candidatePatch.parentFolderId === 'string' && /^\d+$/.test(candidatePatch.parentFolderId.trim())
      ? candidatePatch.parentFolderId.trim()
      : current.parentFolderId;

  const nextComplianceNotes = Array.isArray(candidatePatch.complianceNotes)
    ? candidatePatch.complianceNotes
        .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
        .map(n => n.trim().slice(0, 200))
    : current.complianceNotes;

  const nextUnrecognized = Array.isArray(candidatePatch.unrecognizedRequests)
    ? candidatePatch.unrecognizedRequests
        .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
        .map(n => n.trim().slice(0, 200))
    : current.unrecognizedRequests;

  return recomputeMissingCriticalFields({
    schoolName: nextSchoolName,
    schoolType: nextSchoolType,
    expectedStudents: nextStudents,
    expectedStaff: nextStaff,
    expectedConcurrentUsers: nextConcurrent,
    selectedSuites: nextSuites,
    requestedFeatures: nextFeatures,
    campusLogisticsCapabilities: nextLogistics,
    preferredDeploymentTarget: nextTarget,
    region: nextRegion,
    customDomainRequested: nextCustomDomainRequested,
    customDomainHostname: nextCustomDomainHostname,
    securityTier: nextSecurityTier,
    budgetPreference: nextBudgetPref,
    acquisitionModel: nextAcqModel,
    subscriptionSchedule: nextSchedule,
    requiresDedicatedDatabase: nextRequiresDedicatedDb,
    createNewGcpProject: nextCreateNewProject,
    requestedProjectId: nextProjectId,
    parentOrganizationId: nextParentOrg,
    parentFolderId: nextParentFolder,
    complianceNotes: nextComplianceNotes,
    unrecognizedRequests: nextUnrecognized,
    missingCriticalFields: []
  });
}

function recomputeMissingCriticalFields(req: ExtractedSchoolRequirements): ExtractedSchoolRequirements {
  const missing: string[] = [];
  if (!req.expectedStudents) missing.push('expectedStudents');
  if (req.selectedSuites.length === 0 && req.requestedFeatures.length === 0) missing.push('selectedSuites');
  return {
    ...req,
    missingCriticalFields: missing
  };
}
