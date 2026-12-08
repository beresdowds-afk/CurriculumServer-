# Curriculum Flow — Shared Google Single Sign-On Architecture

## 1. Architectural Overview & Core Principle

Curriculum Flow shares a **single centrally governed Google Single Sign-On (OAuth 2.0 Authorization Code + PKCE `S256` + OpenID Connect RS256 JWKS)** architecture with the Curriculum Server Administration Plane.

This is explicitly **not** a second identity provider, **not** a duplicate Google OAuth client, and **not** a separate administrator store:

- **Common External Identity Provider (AuthN):** Google (`https://accounts.google.com`, scopes `openid email profile`).
- **Central Authentication Service:** `unified-backend` (`/api/v1/platform/auth/*`) owns all Google OAuth transactions, RS256 JWKS verification, cross-surface handoff codes, and server-side session state.
- **Single Identity & Authorization Authority (AuthZ):** Curriculum Server Central IAM (`control_plane.platform_administrators` and `control_plane.platform_admin_google_links`) is the sole authority for platform identity linking and per-surface permissions.
- **Zero Firebase Authentication Dependency:** Neither Curriculum Server nor Curriculum Flow administrative SSO uses Firebase Authentication, Firebase SDKs, or `firebase-admin`.
- **Strict Tenant Isolation:** School-instance users continue to authenticate through SIRAT (`/api/v1/schools/auth/*`, `server/authorization/siratAuthService.ts`, `production.*` tables). School SIRAT tokens are rejected by Curriculum Flow administrative endpoints (`403 PLATFORM_ADMIN_REQUIRED`), and Flow administrative cookies are rejected by school `activeMembership` middleware (`401`). Machine-to-machine `internalService` authentication remains completely separate and unaffected.

---

## 2. Domain & Cookie Topology

Curriculum Server and Curriculum Flow run on distinct production domains:

| Surface | Canonical Production Origin | Cloud Run Service | Runtime Service Account | Google OAuth Secrets? |
|---|---|---|---|---|
| **Central Auth & API Backend** | `https://unified-backend-797788066041.europe-west1.run.app` | `unified-backend` | `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | **YES (ONLY service)** |
| **Curriculum Server Admin Plane** | `https://curriculumserver.com.ng` | `curriculum-server` | `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | **NO** |
| **Curriculum Flow Surface** | `https://curriculumflow.com.ng` | `curriculum-flow` | `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` | **NO** |

Because `curriculumserver.com.ng` and `curriculumflow.com.ng` are different eTLD+1 origins, browser cookies cannot be shared across domains without degrading cookie scope or `SameSite` protections. Instead:

1. Both `curriculum-server` and `curriculum-flow` transparently proxy `/api/*` same-origin to `unified-backend` via `server/security/frontendBackendProxy.ts`.
2. Each surface maintains its own first-party `HttpOnly; Secure; SameSite=Lax` cookies (`cs_admin_session`, `cs_admin_refresh`) scoped strictly to its own origin.
3. Cross-origin authentication completion and surface switching use **short-lived (60-second), single-use, server-hashed, origin-bound, surface-bound opaque handoff codes** stored in `control_plane.platform_admin_surface_handoffs` (migration `066_cross_surface_google_sso.sql`).
4. Both surface sessions are linked by a shared `central_session_group_id` on `control_plane.platform_admin_sessions`, enabling immediate centralized logout and revocation across both surfaces.

---

## 3. End-to-End Authentication & Cross-Surface Handoff Flows

### Flow A: Direct Google SSO initiated from Curriculum Flow (`https://curriculumflow.com.ng`)

```text
Browser (https://curriculumflow.com.ng)
  │
  ├─ 1. User clicks "Continue with Google" in CurriculumFlowAdminLoginGate
  │     GET /api/v1/platform/auth/google/start?mode=json&surface=curriculum_flow&targetOrigin=https://curriculumflow.com.ng&returnTo=/#/flow_admin
  │     (proxied same-origin by curriculum-flow -> unified-backend)
  │     • Validates `targetOrigin` against exact approved surface origins (rejects wildcards/unknown origins)
  │     • Validates `redirectUri` against exact allowlist (defaults to central callback on curriculumserver.com.ng)
  │     • Stores state hash, nonce, AES-256-GCM(PKCE verifier), target_surface='curriculum_flow', target_origin in DB
  │     • Returns https://accounts.google.com/o/oauth2/v2/auth?...
  │
  ├─ 2. User authenticates with Google (single shared OAuth client)
  │
  ├─ 3. Google redirects to central callback:
  │     GET https://curriculumserver.com.ng/api/v1/platform/auth/google/callback?code=...&state=...
  │     • Verifies single-use state, expiry, PKCE S256 verifier, RS256 JWKS ID token signature & claims
  │     • Resolves linked Central IAM admin (`platform_admin_google_links` + `platform_administrators`)
  │     • Evaluates INDEPENDENT Curriculum Flow authorization (`canAccessCurriculumFlow`)
  │       – If denied (e.g., Server-only admin): rejects with `403 FLOW_SURFACE_UNAUTHORIZED`, writes audit event, redirects to Flow with `?auth_error=FLOW_SURFACE_UNAUTHORIZED`
  │     • Mints single-use opaque `handoff_code` (60s TTL, SHA-256 hashed in `platform_admin_surface_handoffs`)
  │     • Redirects browser (302) to:
  │       https://curriculumflow.com.ng/?handoff_code=<opaque>&handoff_return=%2F%23%2Fflow_admin#/flow_admin
  │       (NEVER places Google ID tokens, access tokens, client secrets, or session tokens in the URL)
  │
  └─ 4. Curriculum Flow frontend (`apps/curriculum-flow/src/App.tsx`):
        • Immediately strips `handoff_code` from browser URL via `window.history.replaceState`
        • Calls POST /api/v1/platform/auth/handoff/exchange (same-origin on curriculumflow.com.ng)
          with `{ handoffCode, targetSurface: 'curriculum_flow' }`
        • `unified-backend` verifies SHA-256(handoffCode), expiry (60s), atomic single-use consumption,
          `target_surface === 'curriculum_flow'`, `Origin === target_origin`, and live Central IAM status
        • Creates `curriculum_flow` server-side session + rotating refresh token family
        • Sets first-party `HttpOnly; Secure; SameSite=Lax` cookies on `curriculumflow.com.ng`
        • Renders CurriculumFlowOperationsConsole
```

### Flow B: Authenticated Surface Switch (Curriculum Server ↔ Curriculum Flow)

1. An already-authenticated administrator on `curriculumserver.com.ng` clicks **Curriculum Flow** (or vice versa on `curriculumflow.com.ng` clicks **Curriculum Server**).
2. Frontend calls `POST /api/v1/platform/auth/handoff/create` with `{ targetSurface, returnTo }`.
3. `unified-backend` re-evaluates independent Central IAM permissions for `targetSurface` **before** minting a handoff code:
   - Denied immediately (`403 FLOW_SURFACE_UNAUTHORIZED` or `403 SERVER_SURFACE_UNAUTHORIZED`) if the user lacks authorization on the destination surface, with `cross_surface_handoff_denied` written to the immutable audit log.
4. When authorized, `unified-backend` mints a 60-second single-use `handoff_code` bound to the existing `central_session_group_id`, `targetSurface`, and exact `targetOrigin`.
5. Destination surface redeems the handoff code via `POST /api/v1/platform/auth/handoff/exchange` to receive first-party `HttpOnly; Secure; SameSite=Lax` cookies linked to the same `central_session_group_id`.

---

## 4. Independent Central IAM Surface Authorization Matrix

Access to one surface **never** automatically grants access to the other. Authorization is evaluated independently on every login, handoff, session restoration, and protected API call (`evaluatePlatformAdminSurfaceAuthorization` in `server/authorization/platformAdminGoogleSsoService.ts` and `authorizationMiddleware.curriculumFlowAdministrator` in `server/authorization/middleware.ts`):

| Central IAM Profile | Example Roles / Permissions | Curriculum Server Admin Plane | Curriculum Flow Operations |
|---|---|---|---|
| **Super Administrator** | `super_admin` (`platform.control_plane.all`) | Allowed | Allowed (all `flow.*` scopes) |
| **Server-Only Administrator / Auditor** | `platform_auditor` (`platform.admin.access`, `platform.audit.read`) | Allowed (least-privilege Server routes only) | **DENIED** (`403 FLOW_SURFACE_UNAUTHORIZED` / `403 FLOW_ACCESS_FORBIDDEN`) |
| **Flow-Only Operations Engineer** | `platform_operator` (`flow.admin.access`, `flow.provisioning.manage`, `flow.tenants.configure`, `flow.features.manage`, `flow.monitoring.read`) | **DENIED** (`403 SERVER_SURFACE_UNAUTHORIZED` / `403 SUPER_ADMIN_REQUIRED`) | Allowed (scoped to granted `flow.*` permissions) |
| **Flow Read-Only Monitor** | `platform_operator` (`flow.admin.access`, `flow.monitoring.read`) | **DENIED** | Allowed for `/api/v1/flow/admin/overview` & `/provisioning-status`; **DENIED** mutation routes like `/feature-flags/evaluate` (`403 FLOW_ACCESS_FORBIDDEN`) |
| **Suspended / Revoked Admin** | Any role with `status IN ('suspended', 'revoked')` | **DENIED IMMEDIATELY** | **DENIED IMMEDIATELY** |
| **School-Instance User (SIRAT)** | `principal`, `teacher`, `bursar`, etc. | **DENIED** (`403 PLATFORM_ADMIN_REQUIRED`) | **DENIED** (`403 PLATFORM_ADMIN_REQUIRED`) |

### Protected Curriculum Flow Administrative Endpoints

- `GET /api/v1/flow/admin/overview` — requires `flow.admin.access` (or `super_admin`)
- `GET /api/v1/flow/admin/provisioning-status` — requires `flow.monitoring.read` (or `super_admin`)
- `POST /api/v1/flow/admin/feature-flags/evaluate` — requires `flow.features.manage` (or `super_admin`)

---

## 5. Centralized Revocation, Logout & Correlated Audit Trail

- **Cross-Surface Logout by Default:** `POST /api/v1/platform/auth/logout` defaults to `scope: 'all_surfaces'`, revoking every active session and refresh token family sharing the caller's `central_session_group_id` across both `curriculum_server` and `curriculum_flow`.
- **Central Administrative Revocation:** `POST /api/v1/platform/auth/sessions/revoke` supports `targetSessionId`, `targetCentralGroupId`, and `targetAdminId`, invalidating sessions across all surfaces immediately.
- **Mid-Session Suspension/Unlink:** Suspending or revoking a `platform_administrators` row, unlinking Google identity, or detecting refresh-token reuse immediately terminates sessions on **both** Curriculum Server and Curriculum Flow.
- **Correlated Immutable Audit Events (`control_plane.platform_admin_auth_audit_logs`):**
  - Tagged with `surface` (`curriculum_server`, `curriculum_flow`, or `cross_surface`) and `correlation_group_id` (`central_session_group_id`).
  - Records `curriculum_server_access`, `curriculum_flow_access`, `cross_surface_handoff_issued`, `cross_surface_handoff_exchanged`, `cross_surface_handoff_denied`, alongside core OIDC, refresh-rotation, and revocation events.
  - Strictly sanitized via `sanitizeAuditDetails()` so handoff codes, OAuth codes, tokens, and secrets are never written to logs.
