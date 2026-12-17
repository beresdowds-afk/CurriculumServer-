# Curriculum Server Administration Plane — Google SSO External Configuration & Deployment Guide

> **Operational Status Notice:** Application code, database migrations (`065_platform_admin_google_sso.sql` and `066_cross_surface_google_sso.sql`), and automated tests are implemented in this repository. External Google OAuth credentials, Secret Manager secrets, IAM bindings, database migration execution, Cloud Run deployment, and live Google login verification have **NOT** been executed against production GCP and remain required before live Google sign-in can function.

---

## 1. GCP Project & Cloud Run Service Mapping

| Resource | Exact Value |
|---|---|
| **GCP Project ID** | `curious-subject-477114-e4` |
| **GCP Project Number** | `797788066041` |
| **GCP Region** | `europe-west1` |
| **Backend Cloud Run Service (owns `/api/v1/platform/auth/*` & OAuth secrets)** | `unified-backend` (`https://unified-backend-797788066041.europe-west1.run.app`) |
| **Backend Runtime Service Account** | `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| **Curriculum Server Frontend Service (Admin Plane UI + `/api/*` proxy)** | `curriculum-server` (canonical domain: `https://curriculumserver.com.ng`) |
| **Curriculum Server Runtime Service Account** | `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| **Curriculum Flow Frontend Service (Flow UI + `/api/*` proxy)** | `curriculum-flow` (canonical domain: `https://curriculumflow.com.ng`) |
| **Curriculum Flow Runtime Service Account** | `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| **Central Database Provider** | **Supabase PostgreSQL 17+** (`curriculum-postgres-runtime-url` on Supavisor `:6543` for runtime; `curriculum-postgres-migration-url` on `:5432` for migrations) |

**Why OAuth secrets belong ONLY on `unified-backend`:**
Both `curriculum-server` and `curriculum-flow` serve static SPAs and transparently proxy `/api/*` (including `Set-Cookie` and `302 Location` headers via `server/security/frontendBackendProxy.ts`) to `unified-backend`. Consequently:
- **`unified-backend`** receives the single shared Google OAuth client ID, client secret, and redirect URI via Secret Manager / Cloud Run env vars.
- **`curriculum-server`** and **`curriculum-flow`** require **zero** Google OAuth client secrets and keep cookies strictly first-party on their own domains (using short-lived opaque handoff codes across origins — see `docs/deployment/CURRICULUM_FLOW_GOOGLE_SSO_CONFIGURATION.md`).

---

## 2. Google Cloud Console OAuth 2.0 Client Setup

1. Open **Google Cloud Console → APIs & Services → Google Auth Platform (OAuth Consent Screen)** in project `curious-subject-477114-e4`:
   - Configure application name (e.g. `Curriculum Server Administration Plane`), authorized domain (`curriculumserver.com.ng`), and support email.
   - Scopes required: `openid`, `email`, `profile` (non-sensitive OpenID Connect scopes only).
   - User Type: **Internal** (recommended if all platform administrators are within one Google Workspace organization) or **External** (in Production publishing status if platform administrators include approved non-Workspace Google accounts — Central IAM remains the strict authorization gate in all cases).

2. Open **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application**
   - Name: `curriculum-server-admin-plane-sso`
   - **Authorized JavaScript origins:**
     - Production: `https://curriculumserver.com.ng`
     - AI Studio Preview (if testing in preview):
       - `https://ais-dev-qgnm52ow7ssvvowbf2375u-612548418999.europe-west2.run.app`
       - `https://ais-pre-qgnm52ow7ssvvowbf2375u-612548418999.europe-west2.run.app`
   - **Authorized redirect URIs (must match `GOOGLE_OIDC_REDIRECT_URI` byte-for-byte):**
     - **Production (canonical):**
       `https://curriculumserver.com.ng/api/v1/platform/auth/google/callback`
     - **AI Studio Preview (optional non-production testing):**
       - `https://ais-dev-qgnm52ow7ssvvowbf2375u-612548418999.europe-west2.run.app/api/v1/platform/auth/google/callback`
       - `https://ais-pre-qgnm52ow7ssvvowbf2375u-612548418999.europe-west2.run.app/api/v1/platform/auth/google/callback`

---

## 3. Required GCP APIs

Ensure the following APIs are enabled in `curious-subject-477114-e4`:
- `secretmanager.googleapis.com`
- `run.googleapis.com`
- `cloudkms.googleapis.com`

---

## 4. Secret Manager Secrets & Least-Privilege IAM

Create two dedicated Secret Manager secrets (never commit values to git or embed them in Docker images or frontend bundles):

| Secret Name | Purpose | Mounted Env Var on `unified-backend` |
|---|---|---|
| `curriculum-google-oidc-client-id` | Google OAuth 2.0 Web Client ID | `GOOGLE_OIDC_CLIENT_ID` (or `ADMIN_GOOGLE_OIDC_CLIENT_ID`) |
| `curriculum-google-oidc-client-secret` | Google OAuth 2.0 Web Client Secret | `GOOGLE_OIDC_CLIENT_SECRET` (or `ADMIN_GOOGLE_OIDC_CLIENT_SECRET`) |

### Minimum Required IAM Permission (Secret-Level Scope Only)

Grant `roles/secretmanager.secretAccessor` ONLY to `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` on each individual secret resource (never project-wide Secret Admin):

```bash
# Example commands for an authorized GCP operator (do not run from CI without approval):
gcloud secrets create curriculum-google-oidc-client-id \
  --project=curious-subject-477114-e4 \
  --replication-policy=user-managed --locations=europe-west1

gcloud secrets create curriculum-google-oidc-client-secret \
  --project=curious-subject-477114-e4 \
  --replication-policy=user-managed --locations=europe-west1

# Add secret versions interactively / from secure vault (never shell history)
# gcloud secrets versions add curriculum-google-oidc-client-id --data-file=- --project=curious-subject-477114-e4
# gcloud secrets versions add curriculum-google-oidc-client-secret --data-file=- --project=curious-subject-477114-e4

gcloud secrets add-iam-policy-binding curriculum-google-oidc-client-id \
  --project=curious-subject-477114-e4 \
  --member="serviceAccount:backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com" \
  --role="roles/secretmanager.secretAccessor"

gcloud secrets add-iam-policy-binding curriculum-google-oidc-client-secret \
  --project=curious-subject-477114-e4 \
  --member="serviceAccount:backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com" \
  --role="roles/secretmanager.secretAccessor"
```

---

## 5. Cloud Run Environment Variables

### `unified-backend` (required)

| Variable | Source | Value |
|---|---|---|
| `GOOGLE_OIDC_CLIENT_ID` | Secret Manager (`curriculum-google-oidc-client-id:latest`) | OAuth Web Client ID |
| `GOOGLE_OIDC_CLIENT_SECRET` | Secret Manager (`curriculum-google-oidc-client-secret:latest`) | OAuth Web Client Secret |
| `GOOGLE_OIDC_REDIRECT_URI` | Plain env var | `https://curriculumserver.com.ng/api/v1/platform/auth/google/callback` |
| `GOOGLE_OIDC_ALLOWED_REDIRECT_URIS` | Plain env var (optional exact allowlist) | `https://curriculumserver.com.ng/api/v1/platform/auth/google/callback,https://curriculumflow.com.ng/api/v1/platform/auth/google/callback` |
| `PLATFORM_ALLOWED_SURFACE_ORIGINS` | Plain env var (optional exact origins) | `https://curriculumserver.com.ng,https://curriculumflow.com.ng` |
| `CONTROL_PLANE_SECRET` | Existing Secret Manager secret (`curriculum-control-plane-secret:latest`) | 32+ char signing/encryption secret |
| `NODE_ENV` | Plain env var | `production` |

> **Optional isolation from school-instance SIRAT OAuth client:** If you provision a separate OAuth client exclusively for the Administration Plane & Curriculum Flow operations surfaces, set `ADMIN_GOOGLE_OIDC_CLIENT_ID`, `ADMIN_GOOGLE_OIDC_CLIENT_SECRET`, and `ADMIN_GOOGLE_OIDC_REDIRECT_URI` on `unified-backend`; they take precedence over `GOOGLE_OIDC_*` for `/api/v1/platform/auth/*` without affecting SIRAT.

### `curriculum-server` (frontend SPA + proxy)

- No Google OAuth secrets required.
- Existing `UNIFIED_BACKEND_URL=https://unified-backend-797788066041.europe-west1.run.app` proxies `/api/v1/platform/auth/*` same-origin so cookies remain `SameSite=Lax; HttpOnly; Secure`.
- Leave `VITE_API_URL` unset (or set to `https://curriculumserver.com.ng`) so browser requests use the same-origin proxy.

---

## 6. Controlled Initial Platform Administrator Enrollment

After applying migration `065_platform_admin_google_sso.sql` to the approved Supabase PostgreSQL central database via `MIGRATION_DATABASE_URL`:

1. Insert the initial authorized Super Administrator row into `control_plane.platform_administrators` (inside a verified control-plane transaction) with:
   - `email`: exact verified Google email of the authorized platform super administrator
   - `status`: `'active'`
   - `central_iam_roles`: `ARRAY['super_admin']`
   - `central_iam_permissions`: `ARRAY['platform.admin.access', 'platform.control_plane.all', 'platform.iam.manage', 'platform.audit.read']`
   - `enrollment_status`: `'pending_google_enrollment'`
2. On the administrator's first verified Google sign-in via `https://curriculumserver.com.ng`, the backend binds their immutable Google `sub` in `control_plane.platform_admin_google_links` (`linking_method = 'controlled_initial_enrollment'`) and immediately flips `enrollment_status` to `'enrolled'`.
3. Any subsequent Google user without an explicit linked Central IAM record is rejected with `403 PLATFORM_ADMIN_UNAUTHORIZED` and logged to `control_plane.platform_admin_auth_audit_logs`.

---

## 7. Pre-Production Deployment & Verification Checklist

- [ ] Billing enabled on GCP project `curious-subject-477114-e4`
- [ ] Google OAuth 2.0 Web Client created with exact redirect URI `https://curriculumserver.com.ng/api/v1/platform/auth/google/callback`
- [ ] Secrets `curriculum-google-oidc-client-id` and `curriculum-google-oidc-client-secret` created in Secret Manager (`europe-west1`)
- [ ] `roles/secretmanager.secretAccessor` granted ONLY to `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` on those two secrets
- [ ] Migration `065_platform_admin_google_sso.sql` applied to the approved Supabase PostgreSQL central database via `MIGRATION_DATABASE_URL`
- [ ] Initial authorized platform administrator pre-provisioned in `control_plane.platform_administrators` (`pending_google_enrollment`)
- [ ] Updated `unified-backend` and `curriculum-server` revisions deployed to Cloud Run (`europe-west1`)
- [ ] Live end-to-end verification completed:
  1. Authorized administrator completes **Continue with Google**, refreshes page (session persists via `HttpOnly` cookie), and signs out (session revoked).
  2. Unauthorized Google account receives `403 PLATFORM_ADMIN_UNAUTHORIZED` and is recorded in `control_plane.platform_admin_auth_audit_logs`.
  3. School-instance SIRAT login remains completely unaffected and cannot access Administration Plane routes.
