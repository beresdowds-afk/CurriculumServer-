# School Instance Reusable Authentication Template (SIRAT v1.0.0)

`school_instance_authentication_template` (`v1.0.0`) is the authoritative, reusable authentication, identity, membership, session, and school-scoped authorization template provisioned into every Curriculum Flow school application instance.

---

## 1. Architectural Purpose & Non-Negotiable Boundaries

SIRAT enforces independent, tenant- and instance-isolated authentication and authorization for individual school instances without duplicating or replacing platform control-plane subsystems.

| Boundary | Authoritative System | Relationship with SIRAT |
| --- | --- | --- |
| School-instance auth, identity, Google SSO, credential linking, password recovery, MFA, sessions, memberships, school roles, invitations, first-admin onboarding | **SIRAT (`school_instance_authentication_template` v1.0.0)** | Owned by SIRAT (`server/authorization/siratAuthService.ts`, `siratRoutes.ts`, `authorizationRepository.ts`, `middleware.ts`, `SchoolAuthPortal.tsx`). |
| Institutional ownership verification & privileged platform identity | **Central IAM & Institutional Verification** (`centralOwnershipService.ts`, `centralOwnershipAssertionService.ts`, `platformAdminGoogleSsoService.ts`) | SIRAT verifies signed ownership assertions and `school_local_ownership_mirrors`, records non-session attestations (`requires_local_login = true`, `sessionIssued = false`), and never creates school sessions from Central IAM login. |
| Platform foundation readiness | **CFIPRE** | Separate platform readiness gate; SIRAT does not mutate CFIPRE state. |
| School infrastructure provisioning | **IIAPE** | Separate infrastructure engine; SIRAT provisions auth foundation rows inside `SchoolProvisioningRepository.provision()`. |
| Provisioning lifecycle orchestration | **PIAM / FeatureProvisioningOrchestrator** | SIRAT verifies `school_instance_authentication_template@1.0.0` and reports `SiratActivationReadinessReport`; it never unilaterally marks an application instance `active`. |
| Runtime infrastructure / script governance | **CS-IIME** | Independent execution and governance authority. |
| Commercial plans & entitlements | **Billing / Entitlements / Authoritative Price Book** | Separate commercial authority; SIRAT does not bypass subscription or feature entitlements. |
| SMS / WhatsApp / Email OTP transport | **CMAG** (`server/messaging/otpService.ts`, `deliveryEngine.ts`) | SIRAT delegates all OTP delivery and verification to CMAG with bidirectional `application_instance_id` binding. |

Draft template `SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE` remains non-provisionable (`status: 'draft'`, `provisionable: false`) and is superseded by `school_instance_authentication_template` (`v1.0.0`).

---

## 2. Core Security Invariant: Identity vs Membership vs Instance Access

**An authenticated user is never automatically an active member of a school.**

SIRAT maintains strict separation between:
1. **User Identity** (`production.users`, `production.user_external_identities`): proves who the caller is (scrypt password, RS256 Google OIDC subject, or CMAG OTP).
2. **School Membership** (`production.memberships`): governs school-specific status (`invited -> pending_verification -> active -> suspended / revoked`), evaluated on every request against PostgreSQL.
3. **Application-Instance Session & Grant** (`production.user_sessions`, `production.session_refresh_tokens`, `production.membership_role_assignments`): binds a live session and rotating refresh token family to `(tenant_id, application_instance_id, membership_id)` with DB-derived permissions and resource scopes.

---

## 3. Data Model, Forced RLS & Migrations

SIRAT composes migrations `008`, `010`, `034`, `040`, `052`, and `085`:

- **`052_school_instance_reusable_auth_template.sql`**: Creates 6 Forced-RLS tables (`school_auth_configurations`, `user_external_identities`, `session_refresh_tokens`, `password_recovery_challenges`, `central_iam_verifications`, `school_custom_roles`), extends `user_sessions`, `oidc_auth_states`, and `member_invitations` with `application_instance_id`, seeds `school_instance_authentication_template` v`1.0.0` and SIRAT permissions (`auth.config.read`, `auth.config.manage`, `auth.roles.custom.manage`, `auth.central_iam.verify`, `auth.google.link`), and enforces DB constraints (`CHECK (requires_local_login = true)`, `CHECK (google_require_explicit_link = true)`, `CHECK (role_code <> 'super_admin')`, `prevent_tenant_id_change`).
- **`085_sirat_reconciliation_and_attestation_hardening.sql`** (forward-only, idempotent):
  - Widens `production.memberships.status` CHECK constraint to `('invited', 'pending_verification', 'active', 'suspended', 'revoked')` so self-registration and pre-activation states match runtime code.
  - Adds Central IAM assertion tracking columns (`assertion_id`, `ownership_record_id`, `ownership_record_version`, `attestation_sha256`, `revoked_at`, `revoked_reason`) to `production.central_iam_verifications`.
  - Adds first-administrator onboarding metadata (`first_admin_onboarded_at`, `first_admin_user_id`, `first_admin_verification_id`, `activation_readiness_verified_at`) to `production.school_auth_configurations`.
  - Adds unlink audit metadata (`unlinked_by_user_id`, `unlink_reason`) to `production.user_external_identities`.
  - Adds partial revocation indexes on `production.session_refresh_tokens` and instance-scoped invitation lookup index on `production.member_invitations`.

---

## 4. Authentication Methods & Provider Controls

- **Email & Password**: Scrypt verification (`server/schoolProvisioning.ts`), enforced against `school_auth_configurations.enabled_methods` (`AUTH_METHOD_DISABLED` if disabled), issuing instance-bound sessions + rotating refresh tokens + HttpOnly cookies (`cf_sirat_session`, `cf_sirat_refresh`).
- **Google OIDC SSO (PKCE S256 + RS256 JWKS)**:
  - Public `/api/v1/schools/auth/google/instance/start` is strictly locked to `intent = 'login'` (rejecting `link_account` with `401 AUTHENTICATION_REQUIRED`).
  - Redirect URI must exactly match the school instance's `allowed_redirect_uris`.
  - Callback consumes single-use encrypted PKCE state, verifies `intent === 'login'`, verifies Google RS256 ID token against JWKS (`iss`, `aud`, `exp`, `iat`, `nbf`, `nonce`, `sub`, `email_verified`), and requires an existing `active` row in `production.user_external_identities` plus an `active` school membership.
  - Legacy `/api/v1/schools/auth/oidc/google/callback` (`AuthorizationRepository.consumeOidcAuthStateAndSignIn`) is reconciled to enforce `school_auth_configurations` and require an active `user_external_identities` link (closing the email-only auto-match bypass).
- **Phone SMS, WhatsApp & Email OTP**: Delegated to CMAG (`CmagOtpService`) with strict `application_instance_id` and `purpose` binding, rate limiting, and single-use consumption.
- **MFA (TOTP)**: Enforced via `mfa_challenges` and `user_mfa_factors`, reconciled to persist `application_instance_id` on MFA-verified sessions and tokens.

---

## 5. Explicit Credential Linking & Safe Unlinking

- Authenticated PKCE linking endpoints:
  - `POST /api/v1/schools/auth/google/link/start` (`auth.google.link`) — creates `intent = 'link_account'` state bound to `linking_user_id = actor.userId`.
  - `POST /api/v1/schools/auth/google/link/complete` (`auth.google.link`) — verifies state ownership, exchanges code, validates RS256 ID token + nonce, and links identity.
  - `POST /api/v1/schools/auth/google/link` (`auth.google.link`) — direct verified ID token linking bound to `tenant.applicationInstanceId`.
  - `GET /api/v1/schools/auth/identities` (`activeMembership`) — lists linked identities for the authenticated user within the school instance.
  - `DELETE /api/v1/schools/auth/google/link/:identityId` (`auth.google.link`) — revokes link while enforcing anti-lockout (requires an active password credential before unlinking the only external sign-in method).
- Anti-hijacking: Attempting to link a `provider_subject` already active on another user in the school instance fails closed with `409 GOOGLE_IDENTITY_ALREADY_LINKED`.

---

## 6. Password Recovery & Non-Enumeration

- `POST /api/v1/schools/auth/recovery/request` verifies CMAG availability first and returns an identical `{ accepted: true, message, challengeId, expiresAt }` payload shape for both existing and unknown accounts (issuing an opaque unstored challenge ID for unknown emails that fails closed in `/recovery/complete` with `401 RECOVERY_CHALLENGE_INVALID`).
- `POST /api/v1/schools/auth/recovery/complete` verifies CMAG OTP, validates password strength, updates scrypt password hash, revokes existing school sessions and refresh tokens for the instance, and clears auth cookies.

---

## 7. Session Security, Cookies, Refresh Rotation & Atomic Revocation

- **Instance & Idle Enforcement**: `AuthorizationRepository.authorize()` enforces `revoked_at IS NULL`, `expires_at > now()`, `(idle_expires_at IS NULL OR idle_expires_at > now())`, and `application_instance_id` match on every request.
- **HttpOnly Cookies + CSRF Defense**: SIRAT login, MFA verify, Google callback, and refresh routes set `cf_sirat_session` (`Path=/api/v1`) and `cf_sirat_refresh` (`Path=/api/v1/schools/auth`) with `HttpOnly`, `SameSite=Lax`, and `Secure` on HTTPS/production. `middleware.ts` accepts `cf_sirat_session` fallback with CSRF header/same-origin checks on state-changing HTTP methods, and rejects spoofed `x-tenant-id` / `x-application-instance-id` headers (`403`).
- **Refresh-Token Rotation & Reuse Detection**: Refresh tokens are stored as SHA-256 hashes in `token_family_id` chains. Presenting a consumed or revoked refresh token revokes the entire token family and its parent `user_sessions` row. Presenting a refresh token whose parent session was already revoked/expired also revokes the token family.
- **Atomic Revocation**: `suspendMembership`, `revokeMembership`, `revokeSession`, `revokeOwnOrTenantSession`, and `revokeRole` atomically revoke matching `production.session_refresh_tokens` (and `revokeRole` also revokes active `production.user_sessions`) inside the same DB transaction.

---

## 8. Membership, Invitations, Roles & Guardian-Ward Isolation

- **Membership States**: `invited`, `pending_verification`, `active`, `suspended`, `revoked`. Suspended and revoked memberships are rejected during login, refresh, `authorize()`, and invitation acceptance (`MEMBERSHIP_BLOCKED`).
- **Instance-Bound Invitations**: `createMemberInvitation` persists `application_instance_id`; `acceptMemberInvitation` validates `expectedApplicationInstanceId` (`INVITATION_INSTANCE_MISMATCH`), enforces single-use token rotation, transitions `invited`/`pending_verification` memberships to `active`, and rejects expired or revoked invitations.
- **Anti-Escalation**: System roles (`super_admin`, `tenant_admin`, `proprietor`, `principal`, etc.) cannot be overridden; custom roles and role assignments cannot grant permissions the actor does not currently hold in PostgreSQL; `proprietor` cannot be self-assigned via tenant RBAC (`PROPRIETOR_REQUIRES_CENTRAL_IAM_AUTHORISATION`).
- **Guardian-Ward Isolation**: `getAuthorizedGuardianWards` returns only verified, active, non-revoked guardian-student relationships for the authenticated guardian inside the current school instance.

---

## 9. Central IAM Bridge, First-Administrator Onboarding & Activation Gate

- **Central IAM Attestation (`POST /api/v1/platform/auth/central-iam/verify`)**:
  - Verifies platform administrator authority, validates `production.school_local_ownership_mirrors` (blocking revoked/suspended/restricted ownership), cryptographically verifies optional signed `centralOwnershipAssertionToken` (including expiry, signature, tenant/instance binding, representative email, and version staleness), records an immutable `central_iam_verifications` row with `requires_local_login = true`, and ALWAYS returns `{ requiresLocalLogin: true, sessionIssued: false }`.
- **First-Administrator Onboarding (`POST /api/v1/schools/auth/first-admin/onboard`)**:
  - Consumes a single-use administrator invitation token, requires SIRAT `provisioning_verified = true`, verifies Central IAM ownership mirror & optional signed assertion, enforces 12+ character strong password, activates `tenant_admin` membership, advances lifecycle to `membership_active`, and NEVER issues a school session or marks `application_instances.status = 'active'`.
- **Activation Readiness & Gate**:
  - `GET /api/v1/platform/auth/sirat/readiness/:tenantId/:applicationInstanceId` evaluates 5 checks (`sirat_configuration_present`, `sirat_provisioning_verified`, `auth_methods_configured`, `first_administrator_active`, `central_iam_ownership_valid`) without mutating instance status.
  - `SchoolProvisioningRepository.activateApplication()` refuses to transition `application_instances.status` to `'active'` unless configuration is completed, deployment health is verified, SIRAT `provisioning_verified = true`, an active school administrator membership exists, and Central IAM ownership is valid.
  - Legacy `GET /api/v1/server/onboarding/activate/:token` is retired with `410 LEGACY_DIRECT_ACTIVATION_RETIRED` (eliminating raw token context leakage).

---

## 10. Frontend Portal Reconciliation (`SchoolAuthPortal.tsx` & `SchoolAdminAccessPage.tsx`)

- `SchoolAuthPortal.tsx` implements all 15 school-configurable screens driven by `GET /api/v1/schools/auth/portal-config`, preserving its existing visual layout while:
  - Passing `config.applicationInstanceId` on email/password login, MFA verification, and member invitation acceptance.
  - Handling Google OIDC callback return (`?code=...&state=...`) cleanly via `completeInstanceGoogleSso` and stripping OIDC params from browser history.
  - Enforcing 12-character minimum passwords on invitation acceptance and account activation inputs.
  - Clearing school tokens cleanly (`clearSchoolFlowToken()`) on `session_expired` without disrupting separate control-plane sessions.
- `SchoolAdminAccessPage.tsx` routes Google SSO start/callback, password login, MFA verification, and invitation acceptance through SIRAT instance-bound endpoints whenever `applicationInstanceId` is present.

---

## 11. Audit Logging & Redaction

- All authentication, linking/unlinking, refresh reuse, recovery, first-admin onboarding, readiness evaluation, and Central IAM attestation events write to `production.audit_events` through `sanitizeAuditDetails()`, which recursively strips secrets (`password`, `otp`, `code`, `token`, `secret`, `authorization`, `id_token`, `private_key`, `pkce`, etc.).

---

## 12. Verification & Operational Status Matrix

| Category | Status | Scope & Notes |
| --- | --- | --- |
| **Implemented in Code** | Complete | SIRAT service, routes, capability registry, `AuthorizationRepository`, `middleware.ts`, `SchoolProvisioningRepository.activateApplication`, `server.ts`, `SchoolAuthPortal.tsx`, `SchoolAdminAccessPage.tsx`, `unifiedApiClient.ts`, SQL migration `085`. |
| **Automated Security & Regression Tests** | Verified in CI/Local | `server/authorization/siratAuthTemplate.test.ts` (all 20 SIRAT security & lifecycle scenarios), `server/authorization/authorizationRepository.test.ts`, `server/authorization/platformAdminGoogleSso.test.ts`, `src/components/SchoolAuthPortal.test.tsx`, `npm run test:migrations:static`. |
| **Static Migration & Build Checks** | Verified | Migration `085` static idempotency/syntax check, ESLint on changed files, TypeScript lint, and production Vite/server build (`compile_applet` + `lint_applet`). |
| **Live Production Prerequisites (Not Executed Locally)** | Environment-Dependent | Applying migrations `052` and `085` to live PostgreSQL 16 (`DATABASE_URL`, `CONTROL_PLANE_SECRET`, `CENTRAL_OWNERSHIP_ASSERTION_SECRET`), configuring live Google OAuth client (`GOOGLE_OIDC_CLIENT_ID`, `GOOGLE_OIDC_CLIENT_SECRET`, school redirect URI allowlists), configuring live CMAG SMS/WhatsApp/Email provider secrets in the server vault, and running live-DB RLS integration tests against a provisioned PostgreSQL instance. |

---

## 13. Operational Verification Commands

```bash
# Run SIRAT security & regression tests
npx tsx --test server/authorization/siratAuthTemplate.test.ts
npx tsx --test server/authorization/authorizationRepository.test.ts
npx tsx --test server/authorization/platformAdminGoogleSso.test.ts
npx tsx --test src/components/SchoolAuthPortal.test.tsx

# Verify forward-only SQL migrations statically
npm run test:migrations:static

# Live PostgreSQL provisioning & verification script (requires DATABASE_URL)
./scripts/provision-sirat-auth.sh
```
