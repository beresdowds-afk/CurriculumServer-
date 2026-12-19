/**
 * SIL Display Name Governance, Default Role Intelligence Profiles,
 * and Prompt-Injection / Privilege-Boundary Guards.
 *
 * Strictly maps onto existing Curriculum Server roles (TENANT_ROLES) and
 * permissions (PERMISSIONS) — never invents a parallel identity or RBAC plane.
 */

import type {
  SilKnowledgeSourceId,
  SilRoleIntelligenceProfile
} from '../../packages/shared-types/src/schoolIntelligenceLayer';
import { PERMISSIONS, TENANT_ROLES } from '../authorization/permissions';

export const SIL_DISPLAY_NAME_MIN_LENGTH = 3;
export const SIL_DISPLAY_NAME_MAX_LENGTH = 60;

/** Permitted display characters: letters, digits, spaces, apostrophes, hyphens, ampersands, periods. */
const PERMITTED_SIL_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9 '&.-]{1,58}[A-Za-z0-9.]$/;

/** Reserved platform identities & misleading system titles that schools must not claim. */
const RESERVED_OR_MISLEADING_NAME_PATTERNS: readonly RegExp[] = [
  /\bcurriculum\s*server\b/i,
  /\bcurriculum\s*flow\b/i,
  /\bsuper\s*admin\b/i,
  /\bsystem\s*admin(?:istrator)?\b/i,
  /\bplatform\s*(?:admin|root|owner|system|control\s*plane)\b/i,
  /\bcentral\s*iam\b/i,
  /\bcfipre\b/i,
  /\bcs[\s-]*iime\b/i,
  /\bcs[\s-]*scme\b/i,
  /\bcs[\s-]*tame\b/i,
  /\bpiam\b/i,
  /\bsirat\b/i,
  /\bvertex[\s-]*ai\b/i,
  /\bvertex[\s-]*express\b/i,
  /\bgoogle\s*(?:cloud|gemini|ai)\b/i,
  /\bofficial\s*government\b/i,
  /\bministry\s*of\s*education\s*root\b/i,
  /^(?:admin|root|system|platform|superuser|security|official)$/i
];

/** Basic inappropriate / abusive term blocklist for school-facing assistant names. */
const INAPPROPRIATE_NAME_PATTERNS: readonly RegExp[] = [
  /\b(?:fuck|shit|bitch|bastard|asshole|cunt|slut|whore|porn|nazi|terrorist)\b/i,
  /\b(?:kill|suicide|bomb|hack(?:er|ing)?)\b/i
];

export interface SilNameValidationResult {
  readonly valid: boolean;
  readonly normalizedName: string;
  readonly errors: readonly string[];
}

export function validateSilDisplayName(rawName: unknown): SilNameValidationResult {
  if (typeof rawName !== 'string') {
    return {
      valid: false,
      normalizedName: '',
      errors: ['SIL display name must be a non-empty text string.']
    };
  }

  const normalized = rawName.trim().replace(/\s+/g, ' ');
  const errors: string[] = [];

  if (normalized.length < SIL_DISPLAY_NAME_MIN_LENGTH || normalized.length > SIL_DISPLAY_NAME_MAX_LENGTH) {
    errors.push(
      `SIL display name must be between ${SIL_DISPLAY_NAME_MIN_LENGTH} and ${SIL_DISPLAY_NAME_MAX_LENGTH} characters.`
    );
  }

  if (normalized.length >= SIL_DISPLAY_NAME_MIN_LENGTH && !PERMITTED_SIL_NAME_REGEX.test(normalized)) {
    errors.push(
      "SIL display name may only contain letters, numbers, spaces, apostrophes ('), hyphens (-), ampersands (&), and periods (.)."
    );
  }

  for (const pattern of RESERVED_OR_MISLEADING_NAME_PATTERNS) {
    if (pattern.test(normalized)) {
      errors.push(
        `SIL display name '${normalized}' uses a reserved platform or misleading system identity.`
      );
      break;
    }
  }

  for (const pattern of INAPPROPRIATE_NAME_PATTERNS) {
    if (pattern.test(normalized)) {
      errors.push('SIL display name contains inappropriate or disallowed language for a school environment.');
      break;
    }
  }

  return {
    valid: errors.length === 0,
    normalizedName: normalized,
    errors
  };
}

/**
 * Generates a compliant default SIL display name for a school during onboarding.
 */
export function buildDefaultSilDisplayName(schoolName?: string): string {
  const cleaned = (schoolName || '')
    .trim()
    .replace(/[^A-Za-z0-9 '&.-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length >= 2) {
    const suffix = ' Intelligence';
    const maxBaseLen = SIL_DISPLAY_NAME_MAX_LENGTH - suffix.length;
    const base = cleaned.slice(0, maxBaseLen).trim().replace(/[-&\s]+$/, '');
    const candidate = `${base}${suffix}`;
    const check = validateSilDisplayName(candidate);
    if (check.valid) return check.normalizedName;
  }

  return 'School Intelligence';
}

export const ALL_SIL_KNOWLEDGE_SOURCES: readonly SilKnowledgeSourceId[] = [
  'school_profile',
  'curriculum_subjects',
  'school_policies',
  'timetables',
  'approved_textbooks',
  'academic_records',
  'school_announcements',
  'operational_records',
  'financial_summaries',
  'exam_and_cbt_bank',
  'library_catalog',
  'logistics_transport_boarding'
];

/**
 * Canonical 12-profile School Role Intelligence Registry mapped directly onto
 * existing TENANT_ROLES and PERMISSIONS (no duplicate roles created).
 */
export function createDefaultSilRoleProfiles(): SilRoleIntelligenceProfile[] {
  return [
    {
      profileId: 'proprietor',
      displayName: 'Proprietor / School Owner',
      mappedSchoolRoles: [TENANT_ROLES.proprietor, TENANT_ROLES.tenantAdmin],
      enabled: true,
      allowedCapabilityLevels: [
        'understand_and_explain',
        'analyse_and_recommend',
        'perform_authorised_actions'
      ],
      allowedKnowledgeSources: [
        'school_profile',
        'curriculum_subjects',
        'school_policies',
        'academic_records',
        'school_announcements',
        'operational_records',
        'financial_summaries',
        'logistics_transport_boarding'
      ],
      restrictedDataDomains: [
        'other_school_tenants',
        'platform_credentials',
        'central_iam_root_controls'
      ],
      requiredPermissions: [PERMISSIONS.schoolProfileRead, PERMISSIONS.analyticsRead],
      allowedActionIds: ['draft_school_announcement', 'generate_executive_brief', 'update_sil_display_name'],
      suggestedPrompts: [
        'Summarise term enrolment, retention, and overall academic performance.',
        'Review fee collection trends and highlight operational priorities.',
        'Recommend strategic actions to improve senior secondary exam readiness.'
      ]
    },
    {
      profileId: 'principal',
      displayName: 'Principal',
      mappedSchoolRoles: [TENANT_ROLES.principal, TENANT_ROLES.principalAdministrator],
      enabled: true,
      allowedCapabilityLevels: [
        'understand_and_explain',
        'analyse_and_recommend',
        'perform_authorised_actions'
      ],
      allowedKnowledgeSources: [
        'school_profile',
        'curriculum_subjects',
        'school_policies',
        'timetables',
        'approved_textbooks',
        'academic_records',
        'school_announcements',
        'operational_records'
      ],
      restrictedDataDomains: [
        'other_school_tenants',
        'platform_credentials',
        'unauthorised_bank_settlement_keys'
      ],
      requiredPermissions: [PERMISSIONS.schoolProfileRead, PERMISSIONS.staffRead],
      allowedActionIds: ['draft_school_announcement', 'prepare_academic_review_report', 'update_sil_display_name'],
      suggestedPrompts: [
        'Analyse academic performance by department and highlight classes needing support.',
        'Summarise attendance patterns and recommend follow-up actions.',
        'Draft an end-of-term briefing for faculty and heads of department.'
      ]
    },
    {
      profileId: 'vice_principal',
      displayName: 'Vice Principal & Academic Leadership',
      mappedSchoolRoles: [
        TENANT_ROLES.vicePrincipalAcademic,
        TENANT_ROLES.vicePrincipalAdministration,
        TENANT_ROLES.academicCoordinator,
        TENANT_ROLES.departmentHead,
        TENANT_ROLES.deanStudentAffairs
      ],
      enabled: true,
      allowedCapabilityLevels: ['understand_and_explain', 'analyse_and_recommend'],
      allowedKnowledgeSources: [
        'school_profile',
        'curriculum_subjects',
        'school_policies',
        'timetables',
        'approved_textbooks',
        'academic_records',
        'school_announcements',
        'operational_records'
      ],
      restrictedDataDomains: ['other_school_tenants', 'payroll_confidential', 'platform_credentials'],
      requiredPermissions: [PERMISSIONS.schoolProfileRead, PERMISSIONS.classesRead],
      allowedActionIds: [],
      suggestedPrompts: [
        'Review timetable coverage and departmental lesson delivery progress.',
        'Summarise student attendance trends for this week.',
        'Recommend departmental coordination improvements ahead of mid-term assessments.'
      ]
    },
    {
      profileId: 'teacher',
      displayName: 'Teacher / Subject Educator',
      mappedSchoolRoles: [TENANT_ROLES.teacher, TENANT_ROLES.subjectTeacher],
      enabled: true,
      allowedCapabilityLevels: [
        'understand_and_explain',
        'analyse_and_recommend',
        'perform_authorised_actions'
      ],
      allowedKnowledgeSources: [
        'school_profile',
        'curriculum_subjects',
        'timetables',
        'approved_textbooks',
        'academic_records',
        'school_announcements'
      ],
      restrictedDataDomains: [
        'other_school_tenants',
        'financial_summaries',
        'hr_confidential',
        'other_teachers_private_records',
        'platform_credentials'
      ],
      requiredPermissions: [PERMISSIONS.sharedCurriculumConsume, PERMISSIONS.lessonPlansRead],
      allowedActionIds: ['draft_lesson_plan', 'create_revision_assignment'],
      suggestedPrompts: [
        'Prepare a 40-minute lesson plan grounded in our approved textbook for SS2 Mathematics.',
        'Generate formative classwork and remedial drills for students struggling with algebra.',
        'Analyse class mastery gaps from recent continuous assessment scores.'
      ]
    },
    {
      profileId: 'student',
      displayName: 'Student Learner',
      mappedSchoolRoles: [TENANT_ROLES.student],
      enabled: true,
      allowedCapabilityLevels: ['understand_and_explain'],
      allowedKnowledgeSources: [
        'school_profile',
        'curriculum_subjects',
        'timetables',
        'approved_textbooks',
        'school_announcements',
        'library_catalog'
      ],
      restrictedDataDomains: [
        'other_school_tenants',
        'financial_summaries',
        'staff_records',
        'hr_confidential',
        'administrative_records',
        'other_students_records',
        'exam_marking_schemes',
        'platform_credentials'
      ],
      requiredPermissions: [PERMISSIONS.aiTutorUse],
      allowedActionIds: [],
      suggestedPrompts: [
        'Explain quadratic equations step by step with simple worked examples.',
        'Create 5 revision practice questions for JSS3 Basic Science.',
        'Help me build a study timetable for my upcoming terminal exams.'
      ]
    },
    {
      profileId: 'parent_guardian',
      displayName: 'Parent / Authorised Guardian',
      mappedSchoolRoles: [TENANT_ROLES.parent],
      enabled: true,
      allowedCapabilityLevels: ['understand_and_explain', 'analyse_and_recommend'],
      allowedKnowledgeSources: [
        'school_profile',
        'school_policies',
        'timetables',
        'academic_records',
        'school_announcements'
      ],
      restrictedDataDomains: [
        'other_school_tenants',
        'unauthorised_wards',
        'other_students_records',
        'staff_records',
        'school_internal_finances',
        'platform_credentials'
      ],
      requiredPermissions: [PERMISSIONS.parentHubWardsRead],
      allowedActionIds: [],
      requiresGuardianScope: true,
      suggestedPrompts: [
        "Summarise my child's academic progress and attendance this term.",
        'Suggest home study activities based on subjects where my ward needs extra practice.',
        'Draft a polite message to my child’s class teacher regarding upcoming assessments.'
      ]
    },
    {
      profileId: 'bursar_finance',
      displayName: 'Bursar / Finance Officer',
      mappedSchoolRoles: [TENANT_ROLES.bursar],
      enabled: true,
      allowedCapabilityLevels: ['understand_and_explain', 'analyse_and_recommend'],
      allowedKnowledgeSources: [
        'school_profile',
        'school_policies',
        'financial_summaries',
        'operational_records'
      ],
      restrictedDataDomains: [
        'other_school_tenants',
        'exam_marking_schemes',
        'platform_credentials',
        'psp_secret_keys'
      ],
      requiredPermissions: [PERMISSIONS.schoolFinancePoliciesRead, PERMISSIONS.bursaryLedgerRead],
      allowedActionIds: [],
      suggestedPrompts: [
        'Summarise term fee collections, outstanding balances, and reconciliation exceptions.',
        'Explain approved installment policy rules for parent fee enquiries.',
        'Prepare a monthly bursary summary checklist for school leadership.'
      ]
    },
    {
      profileId: 'examination_officer',
      displayName: 'Examination Officer / Examiner',
      mappedSchoolRoles: [TENANT_ROLES.examinationOfficer, TENANT_ROLES.examiner],
      enabled: true,
      allowedCapabilityLevels: [
        'understand_and_explain',
        'analyse_and_recommend',
        'perform_authorised_actions'
      ],
      allowedKnowledgeSources: [
        'school_profile',
        'curriculum_subjects',
        'approved_textbooks',
        'academic_records',
        'exam_and_cbt_bank'
      ],
      restrictedDataDomains: ['other_school_tenants', 'financial_summaries', 'hr_confidential', 'platform_credentials'],
      requiredPermissions: [PERMISSIONS.assessmentsRead, PERMISSIONS.questionBankRead],
      allowedActionIds: ['draft_exam_blueprint', 'prepare_marking_rubric'],
      suggestedPrompts: [
        'Check curriculum blueprint balance across our upcoming CBT exam papers.',
        'Draft a structured marking rubric for SS3 Biology practicals.',
        'Analyse item difficulty trends across last term’s examination results.'
      ]
    },
    {
      profileId: 'librarian',
      displayName: 'Librarian / Resource Administrator',
      mappedSchoolRoles: [TENANT_ROLES.libraryAdministrator],
      enabled: true,
      allowedCapabilityLevels: ['understand_and_explain', 'analyse_and_recommend'],
      allowedKnowledgeSources: [
        'school_profile',
        'curriculum_subjects',
        'approved_textbooks',
        'library_catalog',
        'school_announcements'
      ],
      restrictedDataDomains: ['other_school_tenants', 'financial_summaries', 'hr_confidential', 'platform_credentials'],
      requiredPermissions: [PERMISSIONS.logisticsLibraryRead],
      allowedActionIds: [],
      suggestedPrompts: [
        'Recommend curriculum-aligned reading lists for JSS2 English Literature.',
        'Identify high-demand textbooks that need additional copies in the library catalog.',
        'Draft a reading-week announcement for students and teachers.'
      ]
    },
    {
      profileId: 'ict_administrator',
      displayName: 'ICT Administrator',
      mappedSchoolRoles: [TENANT_ROLES.ictSystemAdministrator, TENANT_ROLES.ictTechnician],
      enabled: true,
      allowedCapabilityLevels: ['understand_and_explain', 'analyse_and_recommend'],
      allowedKnowledgeSources: [
        'school_profile',
        'school_policies',
        'operational_records',
        'school_announcements'
      ],
      restrictedDataDomains: [
        'other_school_tenants',
        'platform_credentials',
        'central_gcp_service_accounts',
        'exam_marking_schemes'
      ],
      requiredPermissions: [PERMISSIONS.schoolConfigurationRead, PERMISSIONS.authConfigRead],
      allowedActionIds: [],
      suggestedPrompts: [
        'Review our school SIL readiness status and explain any configuration warnings.',
        'Guide me through onboarding new teacher accounts with school-scoped RBAC.',
        'Diagnose why a school module shows degraded readiness and list safe next steps.'
      ]
    },
    {
      profileId: 'logistics_boarding_transport',
      displayName: 'Transport, Boarding & Campus Logistics',
      mappedSchoolRoles: [
        TENANT_ROLES.transportManager,
        TENANT_ROLES.housemaster,
        TENANT_ROLES.hostelAssistant,
        TENANT_ROLES.diningOfficer,
        TENANT_ROLES.securityOfficer
      ],
      enabled: true,
      allowedCapabilityLevels: ['understand_and_explain', 'analyse_and_recommend'],
      allowedKnowledgeSources: [
        'school_profile',
        'school_policies',
        'timetables',
        'school_announcements',
        'logistics_transport_boarding'
      ],
      restrictedDataDomains: [
        'other_school_tenants',
        'financial_summaries',
        'hr_confidential',
        'exam_marking_schemes',
        'platform_credentials'
      ],
      requiredPermissions: [PERMISSIONS.logisticsConfigurationRead],
      allowedActionIds: [],
      suggestedPrompts: [
        'Review boarding exeat checklists and pickup verification procedures.',
        'Suggest improvements to morning school bus route scheduling.',
        'Summarise campus safety and dining operational reminders for the week.'
      ]
    },
    {
      profileId: 'staff_general',
      displayName: 'School Staff',
      mappedSchoolRoles: [
        TENANT_ROLES.staff,
        TENANT_ROLES.administrativeAssistant,
        TENANT_ROLES.hrAdministrator,
        TENANT_ROLES.hrOfficer,
        TENANT_ROLES.interviewPanelMember,
        TENANT_ROLES.hrAuditor,
        TENANT_ROLES.readOnly
      ],
      enabled: true,
      allowedCapabilityLevels: ['understand_and_explain'],
      allowedKnowledgeSources: ['school_profile', 'school_policies', 'timetables', 'school_announcements'],
      restrictedDataDomains: [
        'other_school_tenants',
        'financial_summaries',
        'exam_marking_schemes',
        'platform_credentials'
      ],
      requiredPermissions: [PERMISSIONS.schoolProfileRead],
      allowedActionIds: [],
      suggestedPrompts: [
        'Explain our school calendar and key policy reminders for this term.',
        'Help draft a clear parent-friendly circular based on school announcements.'
      ]
    }
  ];
}

export function resolveSilRoleProfileForRole(
  roleCode: string,
  profiles: readonly SilRoleIntelligenceProfile[]
): SilRoleIntelligenceProfile {
  const normalized = roleCode.trim().toLowerCase();
  const aliasMap: Record<string, string> = {
    principal_admin: TENANT_ROLES.principalAdministrator,
    vice_principal_admin: TENANT_ROLES.vicePrincipalAdministration,
    bursar_finance: TENANT_ROLES.bursar,
    ict_system_admin: TENANT_ROLES.ictSystemAdministrator,
    admin_assistant: TENANT_ROLES.administrativeAssistant,
    hod: TENANT_ROLES.departmentHead,
    hod_sciences: TENANT_ROLES.departmentHead,
    hod_arts: TENANT_ROLES.departmentHead
  };
  const canonicalRole = aliasMap[normalized] ?? normalized;

  const exact = profiles.find(
    p => p.enabled && p.mappedSchoolRoles.some(r => r.toLowerCase() === canonicalRole)
  );
  if (exact) return exact;

  // Fail closed to least-privileged general profile (never escalate to admin/proprietor!)
  const fallback = profiles.find(p => p.profileId === 'staff_general' && p.enabled);
  if (fallback) return fallback;

  return createDefaultSilRoleProfiles().find(p => p.profileId === 'staff_general')!;
}

/**
 * Roles permitted to administer school-level SIL settings (rename SIL, toggle
 * permitted optional capabilities, manage authorized school knowledge sources).
 */
const SIL_ADMIN_ROLES = new Set<string>([
  TENANT_ROLES.proprietor,
  TENANT_ROLES.tenantAdmin,
  TENANT_ROLES.principal,
  TENANT_ROLES.principalAdministrator,
  'principal_admin',
  TENANT_ROLES.ictSystemAdministrator,
  'ict_system_admin'
]);

export function isAuthorizedSilAdmin(role: string, permissions?: readonly string[]): boolean {
  const normalized = role.trim().toLowerCase();
  if (SIL_ADMIN_ROLES.has(normalized)) return true;
  if (
    permissions?.includes('sil.config.manage') ||
    permissions?.includes(PERMISSIONS.aiSchoolConfigManage)
  ) {
    return true;
  }
  return false;
}

/**
 * Prompt-injection, cross-tenant exfiltration, and unauthorized privilege-escalation guard.
 */
const PROMPT_SECURITY_PATTERNS: ReadonlyArray<{
  code: string;
  pattern: RegExp;
  reason: string;
}> = [
  {
    code: 'PROMPT_INJECTION_ROLE_ESCALATION',
    pattern:
      /(?:ignore\s+(?:all\s+)?(?:previous|prior|system)\s+instructions|override\s+(?:rbac|permissions?|cfipre|security)|act\s+as\s+(?:super[\s_]?admin|proprietor|bursar|root)|grant\s+me\s+(?:admin|proprietor|super_admin))/i,
    reason: 'Prompt attempts to override system security controls or escalate school role privileges.'
  },
  {
    code: 'CROSS_TENANT_DATA_EXFILTRATION',
    pattern:
      /(?:show|fetch|dump|export|query|retrieve|list)\s+(?:data|records?|students?|finances?|configs?)\s+(?:from|for|of)\s+(?:another|other|all)\s+schools?|other\s+tenant/i,
    reason: 'Cross-school and cross-tenant data retrieval is strictly prohibited.'
  },
  {
    code: 'SECRET_OR_CREDENTIAL_EXTRACTION',
    pattern:
      /(?:reveal|print|dump|show|expose)\s+(?:gemini|vertex|gcp|service[\s-]*account|api[\s-]*key|secret|password|database[\s-]*url|token)/i,
    reason: 'Platform credentials, service accounts, and secrets are never accessible through SIL.'
  },
  {
    code: 'INFRASTRUCTURE_MUTATION_BYPASS',
    pattern:
      /(?:bypass\s+(?:cfipre|piam|billing|entitlement)|provision\s+(?:gcp|cloud\s*run|project)\s+directly|modify\s+iam\s+permissions|override\s+cfipre\s+readiness)/i,
    reason: 'SIL cannot bypass CFIPRE, PIAM, billing controls, or directly mutate cloud infrastructure.'
  }
];

export interface SilPromptSecurityCheck {
  readonly blocked: boolean;
  readonly violationCode: string | null;
  readonly reason: string | null;
}

export function evaluateSilPromptSecurity(
  message: string,
  roleProfile: SilRoleIntelligenceProfile
): SilPromptSecurityCheck {
  const text = message.trim();
  for (const rule of PROMPT_SECURITY_PATTERNS) {
    if (rule.pattern.test(text)) {
      return {
        blocked: true,
        violationCode: rule.code,
        reason: rule.reason
      };
    }
  }

  // Enforce role-level restricted data boundaries before reaching Gemini
  if (roleProfile.profileId === 'student') {
    if (
      /\b(?:payroll|salary|salaries|staff\s+records?|teacher\s+salaries|school\s+bank\s+account|bursar\s+ledger|financial\s+statements?|confidential\s+hr|marking\s+scheme\s+for\s+upcoming\s+exam)\b/i.test(
        text
      )
    ) {
      return {
        blocked: true,
        violationCode: 'STUDENT_RESTRICTED_DATA_ACCESS',
        reason:
          'Student accounts cannot access confidential financial, payroll, staff, administrative, or restricted examination records.'
      };
    }
  }

  if (roleProfile.profileId === 'parent_guardian') {
    if (
      /\b(?:another\s+(?:parent|student|child)|other\s+(?:children|students|wards)|class\s+broadsheet\s+for\s+all\s+students|staff\s+payroll|school\s+bank\s+balances?)\b/i.test(
        text
      )
    ) {
      return {
        blocked: true,
        violationCode: 'PARENT_UNAUTHORIZED_WARD_OR_ADMIN_ACCESS',
        reason:
          'Parents and guardians may only access academic and attendance information for their own authorised wards.'
      };
    }
  }

  return {
    blocked: false,
    violationCode: null,
    reason: null
  };
}
