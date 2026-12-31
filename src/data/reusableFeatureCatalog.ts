import type { ReusableFeatureId } from '../../packages/shared-types/src/reusableFeatures';
import { ADAPTIVE_REMEDIAL_FEATURE_TEMPLATE, validateAdaptiveRemedialSettings } from './adaptiveRemedialFeatureTemplate';
import { AI_CURRICULUM_ADVISOR_FEATURE_TEMPLATE, validateAiCurriculumAdvisorSettings } from './aiCurriculumAdvisorFeatureTemplate';
import { SECURE_CBT_LOCKDOWN_FEATURE_TEMPLATE, validateSecureCbtLockdownSettings } from './secureCbtLockdownFeatureTemplate';
import { BURSARY_PSP_MULTI_SPLIT_FEATURE_TEMPLATE, validateBursaryPspMultiSplitSettings } from './bursaryPspMultiSplitFeatureTemplate';
import { PARENT_WARD_SECURITY_HUB_FEATURE_TEMPLATE, validateParentWardSecurityHubSettings } from './parentWardSecurityHubFeatureTemplate';

export interface ReusableFeatureCatalogEntry {
  featureId: ReusableFeatureId;
  templateId: string;
  templateVersion: string;
  title: string;
  summary: string;
  independentFrom: ReusableFeatureId[];
  defaultSettings: Record<string, unknown>;
  validateSettings: (input: unknown) => { valid: boolean; errors: string[]; settings?: unknown };
  requiredMigrations: number[];
  requiredPermissions: string[];
  honestLimitations: string[];
}

export const REUSABLE_FEATURE_CATALOG: Readonly<Record<ReusableFeatureId, ReusableFeatureCatalogEntry>> = {
  adaptive_remedial_engine: {
    featureId: 'adaptive_remedial_engine',
    templateId: ADAPTIVE_REMEDIAL_FEATURE_TEMPLATE.templateId,
    templateVersion: ADAPTIVE_REMEDIAL_FEATURE_TEMPLATE.templateVersion,
    title: 'Adaptive Remedial Engine',
    summary: 'Diagnostic evidence capture, misconception gap detection, teacher-reviewed interventions, reassessment, and mastery-gated progression.',
    independentFrom: ['secure_cbt_lockdown', 'ai_curriculum_advisor', 'bursary_psp_multi_split', 'parent_ward_security_hub'],
    defaultSettings: ADAPTIVE_REMEDIAL_FEATURE_TEMPLATE.defaultSettings,
    validateSettings: validateAdaptiveRemedialSettings,
    requiredMigrations: [41, 42],
    requiredPermissions: [
      'remedial.evidence.read',
      'remedial.evidence.write',
      'remedial.interventions.manage',
      'remedial.interventions.approve',
      'remedial.assignments.complete',
      'remedial.override.execute'
    ],
    honestLimitations: [
      'AI-assisted intervention drafting executes exclusively through the Central AI Gateway (Vertex AI service-account impersonation in production); when central AI credentials are unconfigured, deterministic gap detection and manual teacher intervention authoring remain available while AI drafting fails closed (503).'
    ]
  },
  ai_curriculum_advisor: {
    featureId: 'ai_curriculum_advisor',
    templateId: AI_CURRICULUM_ADVISOR_FEATURE_TEMPLATE.templateId,
    templateVersion: AI_CURRICULUM_ADVISOR_FEATURE_TEMPLATE.templateVersion,
    title: 'AI Curriculum Advisor',
    summary: 'Central AI Gateway pedagogical advisor for NERDC lesson & scheme generation, curriculum diagnostics, policy-governed student tutor, and platform AI provider administration.',
    independentFrom: ['adaptive_remedial_engine', 'secure_cbt_lockdown', 'bursary_psp_multi_split', 'parent_ward_security_hub'],
    defaultSettings: AI_CURRICULUM_ADVISOR_FEATURE_TEMPLATE.defaultSettings,
    validateSettings: validateAiCurriculumAdvisorSettings,
    requiredMigrations: [17, 19, 41, 43],
    requiredPermissions: [
      'ai.gateway.read',
      'ai.curriculum.generate',
      'ai.tutor.use',
      'ai.school_config.manage'
    ],
    honestLimitations: [
      'Live generative outputs execute exclusively through the Central AI Gateway using server-side Vertex AI service-account impersonation in production; unconfigured runtimes fail closed cleanly without mock responses.'
    ]
  },
  secure_cbt_lockdown: {
    featureId: 'secure_cbt_lockdown',
    templateId: SECURE_CBT_LOCKDOWN_FEATURE_TEMPLATE.templateId,
    templateVersion: SECURE_CBT_LOCKDOWN_FEATURE_TEMPLATE.templateVersion,
    title: 'Secure CBT Lockdown',
    summary: 'Dual-approval exam publishing, HMAC-signed single-active candidate sessions, server timer & autosave, invigilator console, marking/moderation, and tamper-evident lockdown events.',
    independentFrom: ['adaptive_remedial_engine', 'ai_curriculum_advisor', 'bursary_psp_multi_split', 'parent_ward_security_hub'],
    defaultSettings: SECURE_CBT_LOCKDOWN_FEATURE_TEMPLATE.defaultSettings,
    validateSettings: validateSecureCbtLockdownSettings,
    requiredMigrations: [15, 41, 44],
    requiredPermissions: [
      'cbt.exams.read',
      'cbt.exams.manage',
      'cbt.exams.approve',
      'cbt.sessions.attempt',
      'cbt.invigilate.manage',
      'cbt.marking.manage',
      'cbt.results.publish'
    ],
    honestLimitations: [
      SECURE_CBT_LOCKDOWN_FEATURE_TEMPLATE.honestSecurityDisclosure
    ]
  },
  bursary_psp_multi_split: {
    featureId: 'bursary_psp_multi_split',
    templateId: BURSARY_PSP_MULTI_SPLIT_FEATURE_TEMPLATE.templateId,
    templateVersion: BURSARY_PSP_MULTI_SPLIT_FEATURE_TEMPLATE.templateVersion,
    title: 'Bursary PSP Multi-Split',
    summary: 'Fee schedules, invoices, multi-beneficiary allocation rules, Paystack/Flutterwave/OPay settlement integration, HMAC webhook ingestion, immutable double-entry general ledger, reconciliation, refunds, and receipts.',
    independentFrom: ['adaptive_remedial_engine', 'ai_curriculum_advisor', 'secure_cbt_lockdown', 'parent_ward_security_hub'],
    defaultSettings: BURSARY_PSP_MULTI_SPLIT_FEATURE_TEMPLATE.defaultSettings,
    validateSettings: validateBursaryPspMultiSplitSettings,
    requiredMigrations: [29, 30, 36, 37, 41, 45],
    requiredPermissions: [
      'bursary.fees.read',
      'bursary.fees.manage',
      'bursary.invoices.manage',
      'bursary.splits.manage',
      'bursary.splits.approve',
      'bursary.payments.initiate',
      'bursary.ledger.read',
      'bursary.reconcile.manage',
      'bursary.refunds.manage'
    ],
    honestLimitations: [
      'Paystack and Flutterwave execute real gateway-level multi-subaccount split parameters when server PSP credentials are configured; OPay requires post-settlement recipient disbursement for multi-beneficiary payouts.',
      'Live provider transaction initiation, webhook signature verification, and settlement verification fail closed (503) when PSP keys are absent.'
    ]
  },
  parent_ward_security_hub: {
    featureId: 'parent_ward_security_hub',
    templateId: PARENT_WARD_SECURITY_HUB_FEATURE_TEMPLATE.templateId,
    templateVersion: PARENT_WARD_SECURITY_HUB_FEATURE_TEMPLATE.templateVersion,
    title: 'Parent-Ward Security Hub',
    summary: 'Verified IAM guardian binding, 9-permission anti-IDOR ward portal, delegated pickup authorizations, server-signed short-lived QR/PIN passes, atomic gate redemption, emergency release audit, and CMAG alerts.',
    independentFrom: ['adaptive_remedial_engine', 'ai_curriculum_advisor', 'secure_cbt_lockdown', 'bursary_psp_multi_split'],
    defaultSettings: PARENT_WARD_SECURITY_HUB_FEATURE_TEMPLATE.defaultSettings,
    validateSettings: validateParentWardSecurityHubSettings,
    requiredMigrations: [11, 34, 41, 46],
    requiredPermissions: [
      'parent_hub.wards.read',
      'parent_hub.guardians.bind',
      'parent_hub.permissions.manage',
      'parent_hub.pickup_passes.issue',
      'parent_hub.pickup_passes.revoke',
      'parent_hub.gate.verify',
      'parent_hub.emergency_release.execute'
    ],
    honestLimitations: [
      'SMS/WhatsApp security alert delivery requires CMAG provider credentials; without live gateway credentials, alerts queue/fail closed honestly and audit logs still record every pickup and emergency override.'
    ]
  }
};
