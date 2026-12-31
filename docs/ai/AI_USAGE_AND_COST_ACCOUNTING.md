# AI Usage Metering & Cost Accounting Specification

**Implementation:** `server/ai/modelConfig.ts`, `server/ai/geminiProvider.ts`, `server/ai/usageMetering.ts`, `server/ai/gatewayService.ts`, `server/ai/advisorAndAdminService.ts`
**Database Tables:** `production.ai_gateway_requests`, `production.ai_gateway_usage_metrics`, `production.ai_quota_reservations` (Migrations `017`, `098` & `112`)

---

## 1. Authentic Token Metering (Zero Fabrication)

- Token counts (`prompt_tokens`, `candidates_tokens`, `total_tokens`) are extracted strictly from Vertex AI / Gemini SDK `response.usageMetadata` (`promptTokenCount`, `candidatesTokenCount`, `totalTokenCount`).
- If the provider omits `usageMetadata`, all token fields are stored as `NULL` (never estimated or fabricated in `prompt_tokens`/`candidates_tokens`/`total_tokens`).
- Usage rows are deduplicated by `request_id` (`ON CONFLICT (request_id) DO NOTHING`) so retry loops or replay handlers never double-count consumption.

---

## 2. Strict Separation of Estimated Cost vs. Verified Provider Billing Cost

Vertex AI `generateContent` responses return token counts, **not** invoiced Google Cloud Billing USD charges. The platform explicitly separates these two accounting concepts:

| Column / Field | Meaning | Populated By |
| :--- | :--- | :--- |
| `estimated_cost_usd` | Model-rate cost estimate calculated from authentic `prompt_tokens` and `candidates_tokens` using `GEMINI_MODEL_REGISTRY` (or platform admin rate overrides). | `estimateGeminiUsageCostUsd()` at request completion |
| `cost_basis` | `'estimated_from_model_pricing'` when authentic tokens + rate table exist; `'unavailable'` when token counts are `NULL`; `'verified_provider_billing'` ONLY after Google Cloud Billing export reconciliation. | `PostgresAiGatewayStore.recordUsage()` / Billing Reconciler |
| `pricing_version` | Immutable version tag of the model rate table used for the estimate (e.g., `2026-12-platform-estimate-v1`). | `MODEL_PRICING_VERSION` |
| `verified_provider_cost_usd` | Authoritative USD charge reconciled from Google Cloud Billing BigQuery Export. **Always `NULL` at inference time.** | Offline Billing Reconciliation Pipeline (`NOT IMPLEMENTED` yet — tracked explicitly) |

- Live API response envelopes (`AiTokenUsageSummary`) keep `costMetadataAvailable: false` and `estimatedCostUsd: null` so downstream school applications never misrepresent internal model estimates as verified Google Cloud invoices.

---

## 3. Remediated Usage & Analytics Contracts

1. **Tenant Gateway Usage Endpoint (`CentralAiGatewayService.getUsageStats()`):**
   - Previously returned a hardcoded `monthlyTokensUsed: 0`.
   - Now queries authentic tenant/instance consumption via `store.getTenantMonthlyTokenUsage(tenantId, billingPeriod, applicationInstanceId)` and `store.getTenantMonthlyCostSummary(tenantId, billingPeriod, applicationInstanceId)`, returning live `dailyRequestsUsed`, `monthlyRequestsUsed`, `monthlyTokensUsed`, `estimatedCostUsd`, `verifiedProviderCostUsd`, and `costBasis`.
2. **School & Platform Analytics SQL (`getSchoolUsageSummary()` and `getPlatformAiUsageAnalytics()`):**
   - Join `production.ai_gateway_requests r LEFT JOIN production.ai_gateway_usage_metrics u ON u.request_id = r.id`.
   - Aggregate `COALESCE(u.total_tokens, 0)`, `COALESCE(u.estimated_cost_usd, 0)`, and `COALESCE(u.verified_provider_cost_usd, 0)`.
   - Group by authentic columns `r.calling_application`, `r.capability_id`, `r.model_id`, and `u.billing_period_utc`.
   - Count failures accurately via `r.status NOT IN ('completed', 'succeeded')`.

---

## 4. Attribution Dimensions

Every metered usage record is attributed to:
- `tenant_id` (UUID, immutable)
- `application_instance_id` (UUID)
- `calling_application` (`CURRICULUM_SERVER`, `CURRICULUM_FLOW`, `SCHOOL_INSTANCE`, `PROVISIONING_AGENT`, `TEACHERS_SUITE`)
- `capability_id` (e.g., `TEXTBOOK_GENERATION`, `SCHOOL_EXAMINATION_GENERATION`, `SCHOOL_CBT_GENERATION`, `ASSIGNMENT_GENERATION`, `LECTURE_NOTES_GENERATION`, `TEACHING_GUIDE_GENERATION`)
- `model_id` (actual executed model including fallback transitions)
- `actor_user_id`
- `billing_period_utc` (`YYYY-MM`)
- `reservation_id` (traceable back to `production.ai_quota_reservations`)
