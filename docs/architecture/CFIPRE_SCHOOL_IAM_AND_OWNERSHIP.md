# CFIPRE School Instance IAM (F0/SIRAT) & Central Ownership Verification

## 1. Mandatory F0 Provisioning
- Every provisionable school application (`app_curriculum_flow`, `app_cbt_sovereign`) automatically injects `F0 school_instance_iam` (SIRAT) first in topological install order.
- SIRAT governs local school accounts, memberships, school-scoped roles/permissions, Google OIDC SSO, OTP/MFA, session management, and refresh-token rotation/reuse detection.
- School A sessions can never authenticate into School B; local memberships and sessions are strictly isolated per school instance.

## 2. Central IAM Signed Ownership Assertion Gate
- CFIPRE reuses `server/authorization/centralOwnershipAssertionService.ts` (`verifyCentralOwnershipAssertionToken`) without duplicating the ownership registry.
- Every activation requires a valid, unexpired, unrevoked Central IAM signed assertion bound to:
  - `schoolInstanceId` (`contract.schoolId`)
  - `tenantId` (`contract.tenantId`)
  - `applicationInstanceId` (`contract.applicationInstanceId`)
  - `ownershipRecordId` and `ownershipRecordVersion`
  - `verificationStatus === 'verified'` and `authorisationStatus === 'authorised'`
- Central IAM never issues school-local user sessions; SIRAT remains the sole local authentication authority.

## 3. Mandatory Activation Conditions (`evaluateActivationGates`)
A school instance remains `INACTIVE_FAILED` (`active: false`) until ALL conditions pass:
1. F0 (`school_instance_iam`) provisioned.
2. SIRAT school-instance authentication verified.
3. Cross-school session & tenant isolation verified.
4. Local memberships and RBAC verified.
5. Central IAM signed ownership assertion verified and not revoked.
6. Institutional verification completed (verified legal entity + separate educational operating authorization + verified representative authority) OR legacy proprietor local activation completed. Deferred individual Prembly KYC (6-calendar-month grace period) MUST NOT block CFIPRE provisioning or activation.
7. Principal and ICT administrator authority relationships verified.
8. Database Forced-RLS, tenant storage, migrations, and feature acceptance verified.

## 4. Institutional Legal Verification & Deferred Individual KYC
- See `docs/architecture/INSTITUTIONAL_LEGAL_VERIFICATION_AND_PREMBLY_KYC.md` for the governing institutional verification model (CAC via Prembly or controlled manual verification for government/non-CAC entities, separate Ministry of Education authorization, multi-governance representative authority without mandatory individual proprietor, and deferred 6-calendar-month individual KYC).

