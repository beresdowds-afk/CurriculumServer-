# Curriculum Flow — Shared Google SSO Configuration & Deployment Guide

> **Operational Status Notice:** Application code, database migration (`066_cross_surface_google_sso.sql`), frontend integration (`apps/curriculum-flow/` and `apps/curriculum-server/`), and automated verification suites are implemented in this repository. External Google OAuth credentials, Secret Manager secret creation, IAM bindings, database migration execution (`065` & `066`), Cloud Run revisions, and live end-to-end verification against Google have **NOT** been executed against production GCP and remain required before live Google SSO is operational on Curriculum Flow.

---

## 1. Cloud Run Services & Service Account Boundaries

| Component | Cloud Run Service | Canonical URL | Runtime Service Account | Access to Google OAuth Secrets |
|---|---|---|---|---|
| **Central Auth & API Backend** | `unified-backend` | `https://unified-backend-797788066041.europe-west1.run.app` | `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | **YES — exclusive Secret Manager accessor** |
| **Curriculum Server Admin Plane** | `curriculum-server` | `https://curriculumserver.com.ng` | `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | **NO — zero OAuth secrets** |
| **Curriculum Flow Surface** | `curriculum-flow` | `https://curriculumflow.com.ng` | `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | **NO — zero OAuth secrets** |

**Security Boundary Invariant:**
Neither `curriculum-server` (`cs-frontend-runtime@...`) nor `curriculum-flow` (`cf-frontend-runtime@...`) may ever be granted access to `curriculum-google-oidc-client-secret`. Both frontend services serve static SPAs and proxy `/api/*` requests (including `Set-Cookie`, `Origin`, and `302 Location` headers) to `unified-backend`.

---

## 2. Single Shared Google OAuth 2.0 Web Client Configuration

Use the **same** Google OAuth 2.0 Web Application client (`curriculum-server-admin-plane-sso`) in GCP project `curious-subject-477114-e4` (Project Number `797788066041`, Region `europe-west1`). Do **not** create a duplicate Google OAuth client for Curriculum Flow.

### Authorized JavaScript Origins
- `https://curriculumserver.com.ng`
- `https://curriculumflow.com.ng`
- Non-production preview testing (optional):
  - `https://ais-dev-qgnm52ow7ssvvowbf2375u-612548418999.europe-west2.run.app`
  - `https://ais-pre-qgnm52ow7ssvvowbf2375u-612548418999.europe-west2.run.app`

### Authorized Redirect URIs (Exact, No Wildcards)
- **Production central callback (required):**
  - `https://curriculumserver.com.ng/api/v1/platform/auth/google/callback`
- **Production direct Curriculum Flow callback (optional if direct Flow callback is enabled in `GOOGLE_OIDC_ALLOWED_REDIRECT_URIS`):**
  - `https://curriculumflow.com.ng/api/v1/platform/auth/google/callback`
- **Non-production AI Studio preview callbacks (optional for preview verification):**
  - `https://ais-dev-qgnm52ow7ssvvowbf2375u-612548418999.europe-west2.run.app/api/v1/platform/auth/google/callback`
  - `https://ais-pre-qgnm52ow7ssvvowbf2375u-612548418999.europe-west2.run.app/api/v1/platform/auth/google/callback`

### OAuth Consent Screen
- Authorized domains: `curriculumserver.com.ng` and `curriculumflow.com.ng`
- Scopes: `openid`, `email`, `profile` only.

---

## 3. Environment Variables & Secret Manager Configuration

### `unified-backend` (Cloud Run — `europe-west1`)

| Environment Variable | Source | Exact Production Value |
|---|---|---|
| `GOOGLE_OIDC_CLIENT_ID` | Secret Manager `curriculum-google-oidc-client-id:latest` | Shared Web OAuth Client ID |
| `GOOGLE_OIDC_CLIENT_SECRET` | Secret Manager `curriculum-google-oidc-client-secret:latest` | Shared Web OAuth Client Secret |
| `GOOGLE_OIDC_REDIRECT_URI` | Plain env var | `https://curriculumserver.com.ng/api/v1/platform/auth/google/callback` |
| `GOOGLE_OIDC_ALLOWED_REDIRECT_URIS` | Plain env var (optional comma-separated exact list) | `https://curriculumserver.com.ng/api/v1/platform/auth/google/callback,https://curriculumflow.com.ng/api/v1/platform/auth/google/callback` |
| `PLATFORM_ALLOWED_SURFACE_ORIGINS` | Plain env var (optional comma-separated exact origins) | `https://curriculumserver.com.ng,https://curriculumflow.com.ng` |
| `ALLOWED_ORIGINS` | Existing CORS allowlist | Must include `https://curriculumserver.com.ng` and `https://curriculumflow.com.ng` (exact origins, zero wildcards) |
| `CONTROL_PLANE_SECRET` | Secret Manager `curriculum-control-plane-secret:latest` | Existing 32+ char signing/encryption secret |
| `NODE_ENV` | Plain env var | `production` |

> **Preview environments:** When verifying in AI Studio Preview or staging, include the exact preview origin in `PLATFORM_ALLOWED_SURFACE_ORIGINS` and exact preview callback URI in `GOOGLE_OIDC_ALLOWED_REDIRECT_URIS`. Wildcards (`*`) are unconditionally rejected by `resolvePlatformGoogleOidcConfig()` and `resolveApprovedSurfaceOrigin()`.

### `curriculum-flow` (Cloud Run — `europe-west1`)
- **Zero Google OAuth secrets.**
- `UNIFIED_BACKEND_URL=https://unified-backend-797788066041.europe-west1.run.app` (already configured in `cloudrun/curriculum-flow.yaml` / deployment pipeline).
- Leave `VITE_API_URL` unset (or `https://curriculumflow.com.ng`) so all browser auth requests remain same-origin via `server/security/frontendBackendProxy.ts`.

### `curriculum-server` (Cloud Run — `europe-west1`)
- **Zero Google OAuth secrets.**
- `UNIFIED_BACKEND_URL=https://unified-backend-797788066041.europe-west1.run.app`.

---

## 4. Database Migrations & Central IAM Provisioning

Apply both migrations sequentially against the approved Supabase PostgreSQL central database using `MIGRATION_DATABASE_URL`:
1. `src/db/migrations/065_platform_admin_google_sso.sql` — creates `platform_administrators`, `platform_admin_google_links`, `platform_admin_oidc_transactions`, `platform_admin_sessions`, `platform_admin_refresh_tokens`, `platform_admin_auth_audit_logs`.
2. `src/db/migrations/066_cross_surface_google_sso.sql` — adds `target_surface`, `target_origin`, `surface`, `central_session_group_id`, `correlation_group_id`, and creates `control_plane.platform_admin_surface_handoffs` with Forced RLS.

### Provisioning Curriculum Flow Operators in Central IAM
To grant an operator Curriculum Flow access **without** Curriculum Server Administration Plane super-admin rights, insert into `control_plane.platform_administrators`:
- `status`: `'active'`
- `central_iam_roles`: `ARRAY['platform_operator']`
- `central_iam_permissions`: subset of `ARRAY['flow.admin.access', 'flow.provisioning.manage', 'flow.tenants.configure', 'flow.features.manage', 'flow.monitoring.read']`
- `enrollment_status`: `'pending_google_enrollment'` (binds immutable Google `sub` on first verified Google sign-in, then flips to `'enrolled'`).

---

## 5. Production Rollout & Live Verification Checklist

- [ ] GCP project `curious-subject-477114-e4` billing restored
- [ ] Shared Google OAuth 2.0 Web Client updated with both `curriculumserver.com.ng` and `curriculumflow.com.ng` origins + exact callback URI(s)
- [ ] Secret Manager secrets `curriculum-google-oidc-client-id` & `curriculum-google-oidc-client-secret` accessible ONLY to `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`
- [ ] Migrations `065` and `066` applied and verified on the approved Supabase PostgreSQL central database via `MIGRATION_DATABASE_URL`
- [ ] Updated `unified-backend`, `curriculum-server`, and `curriculum-flow` deployed to Cloud Run (`europe-west1`)
- [ ] Live verification executed across all 5 checks:
  1. Super admin authenticates with Google on `https://curriculumflow.com.ng/#/flow_admin` via central callback + opaque handoff exchange; cookies are `HttpOnly; Secure; SameSite=Lax` and no tokens appear in URLs.
  2. Super admin switches seamlessly between `curriculumserver.com.ng` and `curriculumflow.com.ng` via cross-surface handoff.
  3. Server-only admin (`platform_auditor`) is denied Curriculum Flow (`403 FLOW_SURFACE_UNAUTHORIZED`); Flow-only operator (`platform_operator`) is denied Curriculum Server (`403 SERVER_SURFACE_UNAUTHORIZED`).
  4. Signing out from either surface immediately invalidates sessions on **both** surfaces (`scope: 'all_surfaces'`).
  5. School-instance SIRAT users remain isolated and cannot access `/api/v1/flow/admin/*` or `/api/v1/platform/auth/*`.
