import { randomUUID } from 'node:crypto';
import { GoogleGeminiProviderAdapter } from '../../ai/geminiProvider';
import { resolveGeminiRuntimeConfig } from '../../ai/modelConfig';
import type { AiProviderAdapter } from '../../ai/types';
import {
  extractRequirementsDeterministically,
  mergeAndValidateExtractedRequirements
} from './promptSecurityAndExtraction';
import type {
  CfipreAilDiagnosticReport,
  EvaluatedInfrastructureOption,
  ExtractedSchoolRequirements
} from './types';

export interface CfipreAilGeminiClient {
  extractStructuredRequirements(input: {
    customerMessage: string;
    currentRequirements: ExtractedSchoolRequirements;
  }): Promise<{
    requirements: ExtractedSchoolRequirements;
    source: 'gemini_vertex_ai' | 'deterministic_parser';
    modelId: string | null;
  }>;

  composeConversationalResponse(input: {
    customerMessage: string;
    inputMode: 'text' | 'voice';
    voiceApprovalBlocked: boolean;
    requirements: ExtractedSchoolRequirements;
    options: readonly EvaluatedInfrastructureOption[];
    selectedOption: EvaluatedInfrastructureOption | null;
    approvalInvalidated: boolean;
  }): Promise<{
    assistantMessage: string;
    spokenSummary: string;
    clarifyingQuestions: string[];
    source: 'gemini_vertex_ai' | 'deterministic_composer';
  }>;

  diagnoseFailure(input: {
    failureCategory: CfipreAilDiagnosticReport['failureCategory'];
    failureReasons: readonly string[];
    selectedOption: EvaluatedInfrastructureOption | null;
    alternativeOptions: readonly EvaluatedInfrastructureOption[];
    requirements: ExtractedSchoolRequirements;
  }): Promise<CfipreAilDiagnosticReport>;
}

const EXTRACTION_SYSTEM_INSTRUCTION = `You are CFIPRE-AIL, the Vertex AI requirement extraction specialist for Curriculum Server.
Your ONLY job is to extract structured school provisioning requirements from the customer's natural-language text or voice transcript into strict JSON.
NEVER invent prices, NEVER claim infrastructure is available or approved, NEVER bypass CFIPRE policy, and NEVER authorize billing or provisioning.
Allowed selectedSuites values: administration, teaching, assessment, accounts_billing, logistics_support.
Allowed preferredDeploymentTarget values: shared_application_infrastructure, dedicated_cloud_run_service, dedicated_gcp_project.
Allowed securityTier values: standard, strict, sovereign.
Allowed budgetPreference values: economy, balanced, enterprise.
Allowed acquisitionModel values: subscription, lease_to_own, one_time_purchase.
Allowed subscriptionSchedule values: annual_upfront, three_academic_terms, monthly_instalments_4_per_term.
Return ONLY valid JSON matching the requested fields; omit unknown fields.`;

const CONVERSATION_SYSTEM_INSTRUCTION = `You are CFIPRE-AIL, Curriculum Server's intelligent school provisioning advisor.
Explain infrastructure options, authoritative billing/OPEX breakdowns, CFIPRE readiness checks, and approval requirements clearly in plain business English.
HARD RULES:
1. Quote ONLY the exact authoritative figures provided in the JSON context. Never invent or alter any figure.
2. Never claim blocked, unentitled, or unavailable infrastructure is available.
3. Explicitly note that voice speech can never authorize billing or provisioning — customers must click the authenticated approval control.
4. For dedicated standalone infrastructure, clearly explain that separate internal human/PIAM approval is required after customer billing approval.
Return JSON with keys: assistantMessage (string), spokenSummary (short 2-3 sentence string), clarifyingQuestions (string[]).`;

const DIAGNOSIS_SYSTEM_INSTRUCTION = `You are CFIPRE-AIL's provisioning failure diagnosis specialist.
Given structured CFIPRE readiness blockers, entitlement rejections, infrastructure unavailability, or execution/verification failures, explain the root cause clearly and suggest safe corrective recommendations.
HARD RULES:
1. Never claim failed provisioning succeeded or activated the school.
2. Never claim to mutate cloud infrastructure automatically; all changes require customer confirmation and re-validation through CFIPRE and the Provisioning Orchestrator.
Return JSON with keys: plainLanguageSummary (string), rootCauses (string[]), correctiveRecommendations (array of { title, description, safeActionType, requiresFreshCustomerApproval }).`;

function safeParseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const cleaned = raw.trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim();
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function formatNgn(amount: number): string {
  return `₦${Math.round(amount).toLocaleString('en-NG')}`;
}

export class VertexAiCfipreIntelligenceAdapter implements CfipreAilGeminiClient {
  private readonly provider: AiProviderAdapter;
  private readonly getEnv: () => NodeJS.ProcessEnv;

  constructor(options?: {
    provider?: AiProviderAdapter;
    getEnv?: () => NodeJS.ProcessEnv;
  }) {
    this.getEnv = options?.getEnv ?? (() => process.env);
    this.provider = options?.provider ?? new GoogleGeminiProviderAdapter(undefined, this.getEnv);
  }

  private canInvokeLiveGemini(): boolean {
    return resolveGeminiRuntimeConfig(this.getEnv()).authMode !== 'unconfigured';
  }

  async extractStructuredRequirements(input: {
    customerMessage: string;
    currentRequirements: ExtractedSchoolRequirements;
  }): Promise<{
    requirements: ExtractedSchoolRequirements;
    source: 'gemini_vertex_ai' | 'deterministic_parser';
    modelId: string | null;
  }> {
    const deterministicPatch = extractRequirementsDeterministically(
      input.customerMessage,
      input.currentRequirements
    );
    let merged = mergeAndValidateExtractedRequirements(input.currentRequirements, deterministicPatch);

    if (!this.canInvokeLiveGemini()) {
      return { requirements: merged, source: 'deterministic_parser', modelId: null };
    }

    try {
      const cfg = resolveGeminiRuntimeConfig(this.getEnv());
      const modelId = cfg.defaultModels.fast;
      const response = await this.provider.generate({
        correlationId: `cfipre_ail_extract_${randomUUID().slice(0, 12)}`,
        modelId,
        label: 'cfipre_ail_extract_requirements',
        systemInstruction: EXTRACTION_SYSTEM_INSTRUCTION,
        temperature: 0.1,
        timeoutMs: Math.min(cfg.timeoutMs, 15_000),
        maxRetries: 2,
        responseMimeType: 'application/json',
        contents: JSON.stringify({
          currentRequirements: merged,
          customerMessage: input.customerMessage
        })
      });

      const parsed = safeParseJsonObject(response.rawText);
      if (parsed) {
        merged = mergeAndValidateExtractedRequirements(merged, parsed);
        // Re-apply explicit deterministic constraints for safety (e.g. explicit removal / target switch)
        merged = mergeAndValidateExtractedRequirements(merged, deterministicPatch);
        return {
          requirements: merged,
          source: 'gemini_vertex_ai',
          modelId: response.modelId ?? response.effectiveModelId ?? null
        };
      }
    } catch {
      // Fail gracefully back to deterministic extraction — never fabricate policy or pricing
    }

    return { requirements: merged, source: 'deterministic_parser', modelId: null };
  }

  async composeConversationalResponse(input: {
    customerMessage: string;
    inputMode: 'text' | 'voice';
    voiceApprovalBlocked: boolean;
    requirements: ExtractedSchoolRequirements;
    options: readonly EvaluatedInfrastructureOption[];
    selectedOption: EvaluatedInfrastructureOption | null;
    approvalInvalidated: boolean;
  }): Promise<{
    assistantMessage: string;
    spokenSummary: string;
    clarifyingQuestions: string[];
    source: 'gemini_vertex_ai' | 'deterministic_composer';
  }> {
    const deterministic = this.buildDeterministicResponse(input);

    if (!this.canInvokeLiveGemini()) {
      return { ...deterministic, source: 'deterministic_composer' };
    }

    try {
      const cfg = resolveGeminiRuntimeConfig(this.getEnv());
      const modelId = cfg.defaultModels.standard;
      const summaryContext = {
        inputMode: input.inputMode,
        voiceApprovalBlocked: input.voiceApprovalBlocked,
        approvalInvalidated: input.approvalInvalidated,
        schoolName: input.requirements.schoolName,
        expectedStudents: input.requirements.expectedStudents,
        selectedSuites: input.requirements.selectedSuites,
        region: input.requirements.region,
        missingCriticalFields: input.requirements.missingCriticalFields,
        selectedOption: input.selectedOption
          ? {
              optionId: input.selectedOption.optionId,
              label: input.selectedOption.label,
              deploymentTarget: input.selectedOption.deploymentTarget,
              available: input.selectedOption.available,
              availabilityReason: input.selectedOption.availabilityReason,
              entitled: input.selectedOption.entitled,
              entitlementViolations: input.selectedOption.entitlementViolations,
              readinessProvisionable: input.selectedOption.readinessProvisionable,
              readinessBlockers: input.selectedOption.readinessBlockers,
              requiresInternalHumanApproval: input.selectedOption.requiresInternalHumanApproval,
              pricingAvailable: input.selectedOption.financialBreakdown.pricingAvailable,
              monthlyRecurringNgn: input.selectedOption.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn,
              annualizedGrossTotalNgn: input.selectedOption.financialBreakdown.customerBillableCharges.annualizedGrossTotalNgn,
              oneTimeSetupNgn: input.selectedOption.financialBreakdown.customerBillableCharges.oneTimeSetupChargesNgn,
              vatRatePercent: input.selectedOption.financialBreakdown.customerBillableCharges.vatRatePercent
            }
          : null,
        alternativeOptions: input.options.map(o => ({
          optionId: o.optionId,
          label: o.label,
          cheaperAlternative: o.cheaperAlternative,
          available: o.available,
          entitled: o.entitled,
          monthlyRecurringNgn: o.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn
        }))
      };

      const response = await this.provider.generate({
        correlationId: `cfipre_ail_compose_${randomUUID().slice(0, 12)}`,
        modelId,
        label: 'cfipre_ail_compose_response',
        systemInstruction: CONVERSATION_SYSTEM_INSTRUCTION,
        temperature: 0.2,
        timeoutMs: Math.min(cfg.timeoutMs, 18_000),
        maxRetries: 2,
        responseMimeType: 'application/json',
        contents: JSON.stringify({
          customerMessage: input.customerMessage,
          authoritativeEvaluation: summaryContext
        })
      });

      const parsed = safeParseJsonObject(response.rawText);
      const assistantMessage =
        typeof parsed?.assistantMessage === 'string' && parsed.assistantMessage.trim().length > 20
          ? parsed.assistantMessage.trim()
          : deterministic.assistantMessage;
      const spokenSummary =
        typeof parsed?.spokenSummary === 'string' && parsed.spokenSummary.trim().length > 10
          ? parsed.spokenSummary.trim()
          : deterministic.spokenSummary;
      const clarifyingQuestions = Array.isArray(parsed?.clarifyingQuestions)
        ? parsed.clarifyingQuestions.filter((q): q is string => typeof q === 'string' && q.trim().length > 0).slice(0, 4)
        : deterministic.clarifyingQuestions;

      const finalMessage = input.voiceApprovalBlocked && !/button|authenticated|cannot/i.test(assistantMessage)
        ? `${assistantMessage}\n\nImportant: Voice input cannot authorize billing or initiate provisioning. Please review the financial estimate and use the authenticated "Approve and Proceed" button.`
        : assistantMessage;

      return {
        assistantMessage: finalMessage,
        spokenSummary,
        clarifyingQuestions,
        source: 'gemini_vertex_ai'
      };
    } catch {
      return { ...deterministic, source: 'deterministic_composer' };
    }
  }

  async diagnoseFailure(input: {
    failureCategory: CfipreAilDiagnosticReport['failureCategory'];
    failureReasons: readonly string[];
    selectedOption: EvaluatedInfrastructureOption | null;
    alternativeOptions: readonly EvaluatedInfrastructureOption[];
    requirements: ExtractedSchoolRequirements;
  }): Promise<CfipreAilDiagnosticReport> {
    const deterministic = this.buildDeterministicDiagnosis(input);

    if (!this.canInvokeLiveGemini()) {
      return deterministic;
    }

    try {
      const cfg = resolveGeminiRuntimeConfig(this.getEnv());
      const response = await this.provider.generate({
        correlationId: `cfipre_ail_diag_${randomUUID().slice(0, 12)}`,
        modelId: cfg.defaultModels.reasoning,
        label: 'cfipre_ail_diagnose_failure',
        systemInstruction: DIAGNOSIS_SYSTEM_INSTRUCTION,
        temperature: 0.1,
        timeoutMs: Math.min(cfg.timeoutMs, 18_000),
        maxRetries: 2,
        responseMimeType: 'application/json',
        contents: JSON.stringify({
          failureCategory: input.failureCategory,
          failureReasons: input.failureReasons,
          selectedOption: input.selectedOption
            ? {
                optionId: input.selectedOption.optionId,
                label: input.selectedOption.label,
                deploymentTarget: input.selectedOption.deploymentTarget,
                readinessBlockers: input.selectedOption.readinessBlockers
              }
            : null,
          viableAlternatives: input.alternativeOptions
            .filter(o => o.available && o.entitled && o.readinessProvisionable)
            .map(o => ({
              optionId: o.optionId,
              label: o.label,
              deploymentTarget: o.deploymentTarget,
              monthlyRecurringNgn: o.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn
            }))
        })
      });

      const parsed = safeParseJsonObject(response.rawText);
      if (parsed && typeof parsed.plainLanguageSummary === 'string' && parsed.plainLanguageSummary.trim()) {
        const validActionTypes = new Set([
          'switch_deployment_option',
          'adjust_features',
          'change_region',
          'resolve_verification_evidence',
          'await_internal_approval',
          'retry_via_orchestrator'
        ]);
        const recs = Array.isArray(parsed.correctiveRecommendations)
          ? parsed.correctiveRecommendations
              .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
              .map(r => ({
                recommendationId: `rec_${randomUUID().slice(0, 8)}`,
                title: typeof r.title === 'string' ? r.title.trim() : 'Review corrective step',
                description: typeof r.description === 'string' ? r.description.trim() : '',
                safeActionType: (typeof r.safeActionType === 'string' && validActionTypes.has(r.safeActionType)
                  ? r.safeActionType
                  : 'retry_via_orchestrator') as CfipreAilDiagnosticReport['correctiveRecommendations'][number]['safeActionType'],
                requiresFreshCustomerApproval: Boolean(r.requiresFreshCustomerApproval)
              }))
              .filter(r => r.description.length > 0)
          : [];

        return {
          ...deterministic,
          source: 'gemini_vertex_ai',
          plainLanguageSummary: parsed.plainLanguageSummary.trim(),
          rootCauses: Array.isArray(parsed.rootCauses) && parsed.rootCauses.length > 0
            ? parsed.rootCauses.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
            : deterministic.rootCauses,
          correctiveRecommendations: recs.length > 0 ? recs : deterministic.correctiveRecommendations,
          autoMutationPerformed: false
        };
      }
    } catch {
      // Fall back safely to deterministic CFIPRE diagnosis
    }

    return deterministic;
  }

  private buildDeterministicResponse(input: {
    inputMode: 'text' | 'voice';
    voiceApprovalBlocked: boolean;
    requirements: ExtractedSchoolRequirements;
    options: readonly EvaluatedInfrastructureOption[];
    selectedOption: EvaluatedInfrastructureOption | null;
    approvalInvalidated: boolean;
  }): {
    assistantMessage: string;
    spokenSummary: string;
    clarifyingQuestions: string[];
  } {
    const parts: string[] = [];
    const clarifyingQuestions: string[] = [];

    if (input.voiceApprovalBlocked) {
      parts.push(
        'Voice input is supported for describing requirements and exploring options, but voice cannot authorize billing or initiate provisioning. Please review the financial estimate below and use the authenticated "Approve and Proceed" button when ready.'
      );
    }

    if (input.approvalInvalidated) {
      parts.push(
        'Because your school configuration or pricing estimate changed materially, your previous billing approval has been invalidated. Please review the updated authoritative quote and record fresh approval before provisioning.'
      );
    }

    if (input.requirements.unrecognizedRequests.length > 0) {
      parts.push(`Unsupported platform notice: ${input.requirements.unrecognizedRequests.join(' ')}`);
    }

    const selected = input.selectedOption;
    if (selected) {
      const fb = selected.financialBreakdown;
      if (!selected.available) {
        parts.push(
          `The requested ${selected.label} configuration is currently unavailable: ${selected.availabilityReason || 'Infrastructure capacity or regional availability constraint.'}`
        );
      } else if (!selected.entitled) {
        parts.push(
          `The requested configuration exceeds your current account entitlement: ${selected.entitlementViolations.join(' ')}`
        );
      } else if (!selected.readinessProvisionable) {
        parts.push(
          `CFIPRE readiness validation blocked this configuration (${selected.readinessStatus}): ${selected.readinessBlockers.join(' ')}`
        );
      } else if (!fb.pricingAvailable) {
        parts.push(
          `Authoritative pricing is currently unavailable for this configuration (${fb.pricingUnavailableReason}). Provisioning approval cannot proceed until complete authoritative pricing is configured.`
        );
      } else {
        const schoolLabel = input.requirements.schoolName ? ` for ${input.requirements.schoolName}` : '';
        const studentLabel = input.requirements.expectedStudents
          ? `${input.requirements.expectedStudents.toLocaleString('en-NG')} students`
          : 'your requested capacity';
        parts.push(
          `Recommended configuration${schoolLabel} (${studentLabel}): ${selected.label}. ` +
            `Authoritative monthly recurring OPEX is ${formatNgn(fb.customerBillableCharges.recurringTotalMonthlyNgn)}/month ` +
            `(annualized recurring ${formatNgn(fb.customerBillableCharges.recurringAnnualizedNgn)}, ` +
            `one-time setup ${formatNgn(fb.customerBillableCharges.oneTimeSetupChargesNgn)}, ` +
            `VAT ${fb.customerBillableCharges.vatRatePercent}% = ${formatNgn(fb.customerBillableCharges.vatAmountNgn)}, ` +
            `initial payable total ${formatNgn(fb.customerBillableCharges.initialPayableGrossTotalNgn)}).`
        );

        if (selected.requiresInternalHumanApproval) {
          parts.push(
            `Governance notice: Because this is a standalone dedicated infrastructure topology (${selected.deploymentTarget}), explicit customer billing approval will queue the request for separate internal human/PIAM approval before infrastructure execution begins.`
          );
        } else {
          parts.push(
            'Once you record explicit billing approval via "Approve and Proceed", this validated shared-instance configuration can proceed through the authorized Curriculum Server provisioning workflow.'
          );
        }
      }

      const cheaper = input.options.find(
        o =>
          o.optionId !== selected.optionId &&
          o.available &&
          o.entitled &&
          o.readinessProvisionable &&
          o.financialBreakdown.pricingAvailable &&
          o.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn <
            selected.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn
      );
      if (cheaper) {
        parts.push(
          `Lower-cost alternative available: ${cheaper.label} at ${formatNgn(
            cheaper.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn
          )}/month (${cheaper.upgradePath}).`
        );
      }
    }

    if (input.requirements.missingCriticalFields.includes('expectedStudents')) {
      clarifyingQuestions.push('Approximately how many students and staff will use this school environment?');
    }
    if (input.requirements.missingCriticalFields.includes('selectedSuites')) {
      clarifyingQuestions.push('Which suites do you need (Administration, Teaching, Assessment/CBT, Accounts & Billing, or Campus Logistics)?');
    }
    if (input.requirements.customDomainRequested && !input.requirements.customDomainHostname) {
      clarifyingQuestions.push('What custom domain hostname would you like to configure (for example, portal.yourschool.sch.ng)?');
    }
    if (
      input.requirements.preferredDeploymentTarget === 'dedicated_gcp_project' &&
      !input.requirements.requestedProjectId
    ) {
      clarifyingQuestions.push('For a dedicated Google Cloud project, what target project ID and parent organization/folder ID should be proposed for internal PIAM review?');
    }

    const assistantMessage = parts.join('\n\n') || 'Tell me about your school size, required suites, and whether you prefer shared or dedicated hosting so I can prepare an authoritative CFIPRE recommendation and OPEX estimate.';
    const spokenSummary = selected && selected.financialBreakdown.pricingAvailable && selected.available && selected.entitled && selected.readinessProvisionable
      ? `I have prepared the ${selected.label} recommendation at ${formatNgn(
          selected.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn
        )} per month recurring. ${
          selected.requiresInternalHumanApproval
            ? 'After your billing approval, this dedicated setup requires separate internal human approval.'
            : 'Please review the estimate on screen and use the Approve and Proceed button if you want to continue.'
        }`
      : parts[0] || assistantMessage;

    return { assistantMessage, spokenSummary, clarifyingQuestions };
  }

  private buildDeterministicDiagnosis(input: {
    failureCategory: CfipreAilDiagnosticReport['failureCategory'];
    failureReasons: readonly string[];
    selectedOption: EvaluatedInfrastructureOption | null;
    alternativeOptions: readonly EvaluatedInfrastructureOption[];
    requirements: ExtractedSchoolRequirements;
  }): CfipreAilDiagnosticReport {
    const viableAlternative = input.alternativeOptions.find(
      o => o.available && o.entitled && o.readinessProvisionable && o.financialBreakdown.pricingAvailable
    );
    const recommendations: CfipreAilDiagnosticReport['correctiveRecommendations'] = [];

    if (input.failureCategory === 'infrastructure_unavailable' || input.failureCategory === 'entitlement_exceeded') {
      if (viableAlternative) {
        recommendations.push({
          recommendationId: `rec_${randomUUID().slice(0, 8)}`,
          title: `Switch to ${viableAlternative.label}`,
          description: `${viableAlternative.label} is currently available, within entitlement, and CFIPRE-ready at ${formatNgn(
            viableAlternative.financialBreakdown.customerBillableCharges.recurringTotalMonthlyNgn
          )}/month.`,
          safeActionType: 'switch_deployment_option',
          requiresFreshCustomerApproval: true
        });
      }
      if (input.requirements.region !== 'europe-west1') {
        recommendations.push({
          recommendationId: `rec_${randomUUID().slice(0, 8)}`,
          title: 'Use primary available region (europe-west1)',
          description: 'Select the verified primary region europe-west1 to resolve regional infrastructure availability constraints.',
          safeActionType: 'change_region',
          requiresFreshCustomerApproval: true
        });
      }
    } else if (input.failureCategory === 'cfipre_readiness_blocked') {
      recommendations.push({
        recommendationId: `rec_${randomUUID().slice(0, 8)}`,
        title: 'Remove blocked or deferred features from initial provisioning',
        description: 'Exclude readiness-gated or blocked features (such as deferred central vehicle tracking) so CFIPRE can validate the provisionable feature subset.',
        safeActionType: 'adjust_features',
        requiresFreshCustomerApproval: true
      });
    } else if (input.failureCategory === 'internal_approval_pending') {
      recommendations.push({
        recommendationId: `rec_${randomUUID().slice(0, 8)}`,
        title: 'Await independent internal human / PIAM approval',
        description: 'Dedicated school infrastructure requires separate internal governance approval. Alternatively, you may switch to shared multi-tenant infrastructure to proceed via authorized automation.',
        safeActionType: 'await_internal_approval',
        requiresFreshCustomerApproval: false
      });
    } else if (input.failureCategory === 'verification_failed' || input.failureCategory === 'execution_failed') {
      recommendations.push({
        recommendationId: `rec_${randomUUID().slice(0, 8)}`,
        title: 'Resolve failed verification gates before retrying via Provisioning Orchestrator',
        description: 'Confirm Central IAM ownership assertion, SIRAT authentication, database/storage isolation, and authority verification evidence, then trigger an idempotent retry through the existing Provisioning Orchestrator.',
        safeActionType: 'resolve_verification_evidence',
        requiresFreshCustomerApproval: false
      });
      if (viableAlternative && input.selectedOption && viableAlternative.optionId !== input.selectedOption.optionId) {
        recommendations.push({
          recommendationId: `rec_${randomUUID().slice(0, 8)}`,
          title: `Re-evaluate with ${viableAlternative.label}`,
          description: `If dedicated infrastructure provisioning continues to fail, you may select ${viableAlternative.label} and record fresh billing approval.`,
          safeActionType: 'switch_deployment_option',
          requiresFreshCustomerApproval: true
        });
      }
    } else {
      recommendations.push({
        recommendationId: `rec_${randomUUID().slice(0, 8)}`,
        title: 'Resolve missing authoritative pricing in Commercial Platform Engine',
        description: 'Ensure all selected suites, features, and infrastructure items have active authoritative prices before proceeding.',
        safeActionType: 'adjust_features',
        requiresFreshCustomerApproval: true
      });
    }

    const combinedReasonText = input.failureReasons.join(' ').toLowerCase();
    const isTransientReason =
      input.failureCategory === 'execution_failed' &&
      /\b(timeout|timed\s+out|rate\s+limit|429|503|temporar|transient|network|quota|unavailable\s+temporarily|cloud\s+build\s+busy|retry)\b/i.test(
        combinedReasonText
      );

    const failureNature: CfipreAilDiagnosticReport['failureNature'] =
      input.failureCategory === 'internal_approval_pending'
        ? 'governance_pending'
        : isTransientReason
          ? 'temporary_transient'
          : 'configuration_or_policy';

    const affectedStages: string[] = (() => {
      switch (input.failureCategory) {
        case 'cfipre_readiness_blocked':
          return ['CFIPRE Readiness Validation', 'Feature Composition & Dependency Resolution'];
        case 'entitlement_exceeded':
          return ['Customer Entitlement Enforcement', 'Infrastructure Option Eligibility'];
        case 'infrastructure_unavailable':
          return ['Regional Capacity & Topology Availability Check'];
        case 'pricing_unavailable':
          return ['Authoritative Commercial Price Book & OPEX Calculation'];
        case 'internal_approval_pending':
          return ['Dual-Approval Governance Gate (Internal Human / PIAM Approval)'];
        case 'execution_failed':
          return ['Provisioning Orchestrator Handoff', 'CS-IIME / Cloud Build Infrastructure Execution'];
        case 'verification_failed':
          return ['Verification Engine & Activation Gate (SIRAT / Ownership / Isolation / DB / Storage)'];
      }
    })();

    return {
      diagnosisId: `diag_${randomUUID().slice(0, 10)}`,
      generatedAt: new Date().toISOString(),
      source: 'deterministic_cfipre_analyzer',
      severity: input.failureCategory === 'internal_approval_pending' ? 'warning' : isTransientReason ? 'recoverable' : 'blocking',
      failureNature,
      affectedStages,
      failureCategory: input.failureCategory,
      plainLanguageSummary:
        input.failureReasons.length > 0
          ? `Provisioning did not activate because: ${input.failureReasons.join(' ')} The school instance remains inactive until the issue is resolved and re-verified.`
          : 'Provisioning could not proceed due to a validation or execution failure. The school remains inactive.',
      rootCauses: input.failureReasons.length > 0 ? [...input.failureReasons] : ['Unspecified provisioning failure.'],
      correctiveRecommendations: recommendations,
      autoMutationPerformed: false
    };
  }
}
