# School Instance Reusable Authentication Template (SIRAT v1.0.0)

`school_instance_authentication_template` (`v1.0.0`) is the mandatory, reusable authentication, identity, membership, session, and school-scoped authorization foundation automatically provisioned into every Curriculum Flow school application instance.

## 1. Architectural Boundaries & Non-Duplication

SIRAT extends and composes the platform's existing shared services without creating duplicate messaging, identity, or session engines:

| Concern | Shared / Existing Component Consumed | SIRAT Extension |
| --- | --- | --- |
| Identity, Membership, Roles, Permissions, Sessions | `production.users`, `production.memberships`, `production.roles`, `production.permissions`, `production.user_sessions`, `production.member_invitations`, `production.user_mfa_factors` (`008`, `010`) | Migration `052` adds per-instance auth policy, verified external identities, rotating refresh token families, password recovery challenges, Central IAM verification attestations, and custom school roles. |
| OTP & Messaging Delivery | Central Messaging & Alerts Gateway (`server/messaging/otpService.ts`, `deliveryEngine.ts`, `communicationEngine.ts`) | `CmagOtpService` binds `challengeScope` to `applicationInstanceId` and enforces bidirectional `application_instance_id` verification (`CMAG_APPLICATION_SCOPE_MISMATCH`). |
| Google SSO / OIDC | Existing OIDC state & cryptographic JWKS patterns (`server/authorization/siratAuthService.ts`, `oidc_auth_states`) | Strict PKCE (`S256`), `state`, `nonce`, redirect URI allowlist, cryptographic RS256 JWKS verification, and mandatory explicit verified link in `production.user_external_identities`. |
| Central IAM Privileged Verification | `ServerTenantTokenService` + `platformAdministrator` middleware (`server/authorization/middleware.ts`) | Dedicated `/api/v1/platform/auth/central-iam/verify` attestation endpoint backed by `production.central_iam_verifications` with `CHECK (requires_local_login = true)`. |
| Provisioning & Configuration | `src/data/applicationInstanceConfiguration.ts`, `server/db/schoolProvisioningRepository.ts`, `server/features/provisioningOrchestrator.ts` | Registered as `published` + `provisionable: true`; automatically provisioned inside `SchoolProvisioningRepository.provision()` and verified before marking an instance ready. |

## 2. Hard Isolation Guarantees

1. **Multi-Tenant + Multi-Instance Isolation**:
   - All 6 SIRAT tables enforce `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` using `production.verified_authorization_context_kind()` and signed transaction-local `app.tenant_id`.
   - `prevent_tenant_id_change` triggers prevent cross-tenant row reassignment.
   - Sessions (`production.user_sessions`), signed tokens (`ServerTenantTokenService`), and refresh tokens (`production.session_refresh_tokens`) carry `tenant_id`, `application_instance_id`, and `membership_id`.
   - `validateInstanceSessionBinding` rejects any attempt to reuse a session or token issued for School A inside School B.
2. **Independent School Auth vs Central IAM**:
   - Curriculum Server Central IAM verifies privileged platform/proprietor/provisioning identities only (`sessionIssued: false`, `requiresLocalLogin: true`).
   - Central IAM verification **never** creates a school session, **never** bypasses local school membership/login, and **never** grants implicit school access.
3. **Google SSO Explicit Account Linking**:
   - Google OIDC tokens are cryptographically verified against RS256 JWKS (`iss`, `aud`, `exp`, `iat`, `nbf`, `nonce`, `sub`, `email_verified`).
   - Matching by email alone never creates a user, never creates a school membership, and never grants privileges.
   - Login requires an existing `active` row in `production.user_external_identities` matching `(tenant_id, application_instance_id, provider='google', provider_subject)` plus an `active` school membership.
   - Account linking prevents hijacking an external identity already bound to another user.
4. **Refresh-Token Rotation & Reuse Detection**:
   - Refresh tokens are stored exclusively as SHA-256 hashes grouped by `token_family_id`.
   - Every refresh rotates the token and marks the predecessor `consumed_at`.
   - Presenting an already-consumed refresh token triggers reuse detection: the entire `token_family_id` and its parent `user_sessions` row are immediately revoked and audited.
5. **Custom Roles Anti-Escalation**:
   - `production.school_custom_roles` enforces `CHECK (role_code <> 'super_admin')`.
   - Service logic blocks overriding system roles and blocks assigning any permission not held by the creating actor.
6. **Guardian-Ward Isolation**:
   - `getAuthorizedGuardianWards` returns only verified, active guardian-to-student relationships scoped to the authenticated tenant and application instance.
7. **Audit Redaction**:
   - `sanitizeAuditDetails` recursively strips secrets (`password`, `otp`, `token`, `secret`, `authorization`, `id_token`, `private_key`, etc.) before writing `production.audit_events`.

## 3. Database Migration (`052_school_instance_reusable_auth_template.sql`)

- Forward-only and idempotent (`IF NOT EXISTS` / guarded `DO $$` blocks).
- Adds 6 Forced-RLS tables:
  - `production.school_auth_configurations`
  - `production.user_external_identities`
  - `production.session_refresh_tokens`
  - `production.password_recovery_challenges`
  - `production.central_iam_verifications`
  - `production.school_custom_roles`
- Backward-compatibly extends `production.user_sessions`, `production.oidc_auth_states`, and `production.member_invitations`.
- Seeds `production.application_templates` (`school_instance_authentication_template` v`1.0.0`) and 5 permissions (`auth.config.read`, `auth.config.manage`, `auth.roles.custom.manage`, `auth.central_iam.verify`, `auth.google.link`) with role grants.

## 4. Reusable Authentication Frontend (`src/components/SchoolAuthPortal.tsx`)

Implements all 15 school-configurable authentication and access screens driven by `GET /api/v1/schools/auth/portal-config`:

1. School Login (`school_login`)
2. Google SSO Login (`google_sso_login`)
3. Email + Password Login (`email_password_login`)
4. Phone OTP Login (`phone_otp_login` via CMAG)
5. Email OTP Login (`email_otp_login` via CMAG)
6. WhatsApp OTP Login (`whatsapp_otp_login` via CMAG)
7. Account Registration (`account_registration` — policy-gated, non-privileged roles only)
8. Invitation Acceptance (`invitation_acceptance`)
9. Account Activation (`account_activation`)
10. Password Recovery (`password_recovery` via CMAG)
11. MFA Verification (`mfa_verification`)
12. Parent / Guardian Access (`parent_guardian_access`)
13. Student Access (`student_access`)
14. Staff Access (`staff_access`)
15. Session Expired & Access Denied (`session_expired`, `access_denied`)

## 5. Provisioning & Operational Verification

- Every new school instance provisioned via `SchoolProvisioningRepository.provision()` automatically executes `provisionSiratFoundationInTransaction()` and `runSiratProvisioningChecksInTransaction()`, recording the `provision_authentication_foundation` workflow step and refusing to mark the instance ready if any check fails.
- Every feature-suite provisioning run in `FeatureProvisioningOrchestrator` prepends `verify:school_instance_authentication_template@1.0.0`.
- Operators can verify migrations, Forced RLS policies, and acceptance tests using:

```bash
./scripts/provision-sirat-auth.sh
./scripts/provision-sirat-auth.sh --tests-only
```

### Live Environment Prerequisites
Production deployment requires:
- PostgreSQL 16 with `DATABASE_URL` and `CONTROL_PLANE_SECRET` configured and migration `052` applied.
- Live Google OAuth client credentials (`GOOGLE_OIDC_CLIENT_ID`, `GOOGLE_OIDC_CLIENT_SECRET`, redirect URI allowlist) for real Google SSO exchanges.
- Live CMAG provider credentials (SMS / WhatsApp / Email providers) in the server secret vault for external OTP delivery.
