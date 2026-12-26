# School Instance AI Activation & Lifecycle Guide

**Implementation:** `server/ai/schoolAiActivationService.ts`, `server/ai/advisorAndAdminRoutes.ts`
**Database Tables:** `production.tenant_ai_entitlements`, `production.school_ai_configurations`, `production.school_ai_activation_events` (Migration `098`)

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

## 4. Lifecycle State Transitions

| Action | Method / Endpoint | Required Inputs | Immediate Gateway Effect |
| :--- | :--- | :--- | :--- |
| **Activate** | `activateSchoolInstanceAi` / `POST /api/platform/ai/schools/activate` | `tenantId`, `applicationInstanceId`, `schoolId`, `authorizedMonthlyTokenCap`, optional `idempotencyKey` | Creates/updates active entitlement (`status='active'`, `activation_status='active'`) and `school_ai_configurations` (`activation_state='active'`). |
| **Suspend** | `suspendSchoolInstanceAi` / `POST /api/platform/ai/schools/suspend` | `tenantId`, `applicationInstanceId`, non-empty `reason` | Sets entitlement `status='suspended'`, `activation_status='suspended'` and school config `activation_state='suspended'`. Gateway immediately blocks requests with `403 ENTITLEMENT_DENIED`. |
| **Restore** | `restoreSchoolInstanceAi` / `POST /api/platform/ai/schools/restore` | `tenantId`, `applicationInstanceId`, `reason`, mandatory `approvalReference` | Re-verifies provisioned instance and active commercial subscription before restoring `active` state. Rejects restoration if `approvalReference` is empty or subscription is still inactive. |
| **Revoke** | `revokeSchoolInstanceAi` / `POST /api/platform/ai/schools/revoke` | `tenantId`, `applicationInstanceId`, non-empty `reason` | Permanently marks entitlement and school config `revoked`. Requires full re-activation workflow under a new verified subscription to re-enable. |

---

## 5. School Administrator Self-Service Boundaries

Once activated, authorized school administrators (`school_admin`) may configure school-local preferences (`curriculumStandard`, `defaultModelTier`, `softCapPercent`, `requireTeacherReviewForLessonDrafts`, `enableStudentPolicyTutor`, `requireParentConsentForMinorTutoring`, and `monthlyTokenBudget`), subject to two hard invariants:
1. School admins CANNOT activate, restore, or bypass a platform suspension/revocation.
2. School admins CANNOT raise `monthlyTokenBudget` above `authorized_commercial_token_cap` (or the active entitlement's commercial ceiling); attempting to do so returns `403 FORBIDDEN`.
