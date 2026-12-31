# School Instance AI Activation & Lifecycle Guide

**Implementation:** `server/ai/schoolAiActivationService.ts`, `server/ai/advisorAndAdminService.ts`, `server/ai/advisorAndAdminRoutes.ts`
**Database Tables:** `production.tenant_ai_entitlements`, `production.school_ai_configurations`, `production.school_ai_activation_events` (Migrations `098` & `112`)

---

## 1. Activation Model

Provisioned school instances NEVER receive platform Gemini credentials or direct Google Cloud Vertex AI access. Instead, the central platform grants application-level AI entitlements bound strictly to `(tenant_id, application_instance_id, application_id)`.

---

## 2. Mandatory Pre-Conditions (Fail-Closed)

`SchoolAiActivationService.activateSchoolInstanceAi()` enforces all preconditions atomically inside a control-plane transaction before issuing an entitlement:

1. **Platform Authority:** Caller must hold verified `super_admin` control-plane authority.
2. **Provisioned School Instance:** Row must exist in `production.application_instances` for `(tenant_id, application_instance_id)` and must NOT be in `failed`, `deprovisioned`, `terminated`, `suspended`, or `revoked` state.
3. **Verified Active Commercial Subscription:** Active or `grace_period` subscription must be verified in `billing.subscriptions` (or explicitly passed by verified billing orchestration). Missing, `suspended`, `expired`, `cancelled`, or `revoked` subscriptions fail closed with `403 ENTITLEMENT_DENIED`.
4. **Registered Model & Capability Validation:** All requested `allowedModels` are validated against `GEMINI_MODEL_REGISTRY`; deprecated/unregistered models fail closed (`400 VALIDATION_ERROR`).
5. **Commercial Cap Clamping:** `initialSchoolTokenBudget` is clamped so `configuredMonthlyTokenBudget <= authorizedCommercialTokenCap`.

---

## 3. Idempotent Activation

- Callers supply `idempotencyKey` (e.g., `activate:<tenantId>:<instanceId>:<subscriptionId>`).
- Before mutating state, `SchoolAiActivationService` checks `production.school_ai_activation_events` for an existing `action = 'activate'` record with the same `(tenant_id, application_instance_id, idempotency_key)`.
- Replayed activation calls return the original entitlement snapshot with `idempotentReplay: true` and do not create duplicate entitlements or audit spam.

---

## 4. Lifecycle State Transitions & Commercial Governance

All endpoints are mounted under `/api/v1/platform/ai/schools/:tenantId/instances/:instanceId/`:

| Action | Method / Endpoint | Required Inputs | Immediate Gateway Effect |
| :--- | :--- | :--- | :--- |
| **Activate** | `activateSchoolInstanceAi` / `POST .../activate` | `schoolId`, `authorizedMonthlyTokenCap`, optional `idempotencyKey`, `allowedCapabilities`, `allowedModels` | Creates/updates active entitlement (`status='active'`, `activation_status='active'`) and `school_ai_configurations` (`activation_state='active'`). |
| **Inspect Status** | `getSchoolAiStatus` / `GET .../status` | `tenantId`, `instanceId` | Returns current entitlement, `school_ai_configurations` snapshot, commercial cap, and recent activation lifecycle events. |
| **Update Commercial Cap** | `updateSchoolCommercialTokenCap` / `PUT .../commercial-cap` | `authorizedMonthlyTokenCap` (`> 0`), non-empty `reason` | Updates `commercial_monthly_token_cap` & `authorized_commercial_token_cap`, clamps `monthly_token_budget` if higher, and logs `school_commercial_cap_updated`. |
| **Reconcile Subscription** | `reconcileCommercialSubscriptionStatus` / `POST .../reconcile-subscription` | `subscriptionStatus` (`active`/`grace_period`/`suspended`/`expired`/`cancelled`/`revoked`), non-empty `reason` | Immediately suspends AI on `suspended`/`expired`, revokes AI on `cancelled`/`revoked`, and updates `commercial_subscription_status` on `active`/`grace_period` without bypassing explicit restoration approval for suspended instances. |
| **Suspend** | `suspendSchoolInstanceAi` / `POST .../suspend` | non-empty `reason` | Sets entitlement `status='suspended'`, `activation_status='suspended'` and school config `activation_state='suspended'`. Gateway immediately blocks requests with `403 ENTITLEMENT_DENIED`. |
| **Restore** | `restoreSchoolInstanceAi` / `POST .../restore` | `reason`, mandatory `approvalReference` | Re-verifies provisioned instance and active commercial subscription before restoring `active` state. Rejects restoration if `approvalReference` is empty or subscription is still inactive. |
| **Revoke** | `revokeSchoolInstanceAi` / `POST .../revoke` | non-empty `reason` | Permanently marks entitlement and school config `revoked`. Requires full re-activation workflow under a new verified subscription to re-enable. |

---

## 5. School Administrator Self-Service Boundaries

Once activated, authorized school administrators (`school_admin`) may configure school-local preferences (`curriculumStandard`, `defaultModelTier`, `softCapPercent`, `requireTeacherReviewForLessonDrafts`, `enableStudentPolicyTutor`, `requireParentConsentForMinorTutoring`, and `monthlyTokenBudget`), subject to hard invariants:
1. School admins CANNOT activate, restore, or mutate configuration while `activation_state` is `'suspended'` or `'revoked'` (`403 ENTITLEMENT_DENIED`).
2. School admins CANNOT raise `monthlyTokenBudget` above `authorized_commercial_token_cap` (or the active entitlement's commercial ceiling); attempting to do so returns `403 FORBIDDEN`.
3. `softCapPercent` is validated strictly within `[50, 99]`, `curriculumStandard` within `['NERDC', 'WAEC', 'NECO', 'BECE']`, and `defaultModelTier` within `['fast', 'standard', 'reasoning']` (`400 VALIDATION_ERROR`).
4. Both `executeAdvisorChat` and `executeStudentTutor` enforce `schoolConfig.activationState === 'active'` before invoking the Central AI Gateway.
