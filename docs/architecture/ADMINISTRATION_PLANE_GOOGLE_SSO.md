# Curriculum Server Administration Plane — Google Single Sign-On Architecture

## 1. Architectural Decision & Scope

Curriculum Server Administration Plane uses **standard Google OAuth 2.0 Authorization Code flow with PKCE (`S256`) and OpenID Connect (RS256 JWKS verification)**.

- **Zero Firebase Authentication dependency:** No Firebase SDK, Firebase Authentication library, or Firebase Auth configuration is used for Administration Plane or Curriculum Flow administrative SSO.
- **Shared dual-surface administrative architecture:** This central Google OAuth 2.0 / OIDC service (`control_plane.*` tables, `/api/v1/platform/auth/*` routes on `unified-backend`) authenticates authorized platform administrators for both the **Curriculum Server Administration Plane** (`apps/curriculum-server/`) and the **Curriculum Flow Operations Plane** (`apps/curriculum-flow/`), with independent Central IAM per-surface authorization and short-lived single-use cross-surface handoff codes. See `docs/architecture/CURRICULUM_FLOW_GOOGLE_SSO.md` for full Curriculum Flow cross-surface details.
- **Strict domain separation from school-instance SIRAT:** School-instance users authenticate through SIRAT (`server/authorization/siratAuthService.ts`, `/api/v1/schools/auth/*`, `production.*` tables). Administration Plane and Curriculum Flow admin sessions are rejected by school-instance `authorizationMiddleware.activeMembership`; school-instance SIRAT tokens are rejected by `authorizationMiddleware.platformAdministrator`, `authorizationMiddleware.curriculumFlowAdministrator`, and `/api/v1/platform/auth/session`.

---

## 2. Authentication vs. Authorization Separation

Google is strictly an **Identity Provider (AuthN)** — never an authorization authority:

1. **Identity Verification (Google OIDC):**
   - Exchanges the single-use authorization code + encrypted PKCE `code_verifier` directly from `unified-backend` to `https://oauth2.googleapis.com/token`.
   - Verifies the returned ID token cryptographically using Google's RS256 JWKS (`verifyGoogleOidcIdToken`), checking `alg === RS256`, `iss` (`https://accounts.google.com` or `accounts.google.com`), exact `aud` (`GOOGLE_OIDC_CLIENT_ID`), `exp`/`iat`, exact single-use `nonce`, non-empty `sub`, and `email_verified === true`.
   - Immediately discards Google `access_token`, `refresh_token`, and raw `id_token`; none of these are ever returned to the browser, stored in cookies, or logged.

2. **Platform Authorization (Curriculum Server Central IAM):**
   - Resolves an authoritative `control_plane.platform_administrators` record ONLY via an active 1:1 `google_sub` link in `control_plane.platform_admin_google_links` (or controlled initial enrollment when an existing pre-provisioned administrator record is explicitly marked `pending_google_enrollment`).
   - Enforces `status === 'active'` (blocks `suspended` and `revoked` accounts with `403`).
   - Enforces non-empty Central IAM roles (`super_admin`, `platform_operator`, `platform_auditor`, `platform_support`) and valid Central IAM permissions (`platform.admin.access` or `platform.control_plane.all`).
   - **Never auto-creates administrator accounts**, **never auto-assigns `super_admin`**, and **never authorizes based on Google Workspace domain (`hd`) or email-domain matching**.

---

## 3. End-to-End Flow

```text
Browser (curriculumserver.com.ng)
  │
  ├─ 1. GET /api/v1/platform/auth/google/start
  │     (proxied same-origin by curriculum-server -> unified-backend)
  │     • Generates cryptographically random state, nonce, PKCE verifier (S256), and txCookie
  │     • Stores SHA-256(state), nonce, AES-256-GCM(verifier), SHA-256(txCookie), expiresAt in DB
  │     • Sets HttpOnly cookie `cs_admin_oidc_tx` (Path=/api/v1/platform/auth/google, SameSite=Lax)
  │     • Returns / redirects to https://accounts.google.com/o/oauth2/v2/auth
  │
  ├─ 2. User authenticates at Google (scopes: `openid email profile`)
  │
  ├─ 3. GET /api/v1/platform/auth/google/callback?code=...&state=...
  │     • Clears `cs_admin_oidc_tx` cookie immediately
  │     • Validates single-use state, expiry, and browser txCookie binding (login-CSRF defense)
  │     • Atomically marks transaction consumed BEFORE code exchange (prevents replays)
  │     • Exchanges code + PKCE verifier at Google token endpoint & verifies RS256 ID token
  │     • Resolves linked Central IAM platform administrator & verifies active status + roles
  │     • Revokes any pre-existing browser session (session fixation protection)
  │     • Creates server-side session + rotating refresh token family
  │     • Sets HttpOnly cookies `cs_admin_session` (Path=/) and `cs_admin_refresh` (Path=/api/v1/platform/auth)
  │     • Redirects browser back to sanitized `returnTo` path
  │
  └─ 4. GET /api/v1/platform/auth/session
        • Validates cookie hash against server-side session table + live Central IAM status
        • Restores Administration Plane UI state without exposing any Google tokens
```

---

## 4. Account Linking & Controlled Initial Super-Admin Enrollment

Implemented in `src/db/migrations/065_platform_admin_google_sso.sql` and `server/authorization/platformAdminGoogleSsoService.ts`:

- **1:1 Binding Invariant:** Partial unique indexes on `control_plane.platform_admin_google_links` (`WHERE unlinked_at IS NULL`) guarantee that:
  - One Google `sub` can never be linked to more than one platform administrator.
  - One platform administrator holds at most one active Google identity link at a time.
- **No Email-Only Account Takeover:** If an administrator record is already `enrolled` without a Google link, signing in with Google is rejected with `403 GOOGLE_ACCOUNT_NOT_LINKED`.
- **Authenticated Linking (`POST /api/v1/platform/auth/google/link/start`):** An authenticated active administrator initiates a `link` transaction; callback verifies that the Google account's verified email matches the administrator's Central IAM email and that `google_sub` is unbound.
- **Controlled Initial Enrollment:** For bootstrapping an initial authorized super administrator, a Central IAM record is pre-provisioned in `control_plane.platform_administrators` with `enrollment_status = 'pending_google_enrollment'`. On first verified Google sign-in matching that email, the system binds `google_sub` once (`linking_method = 'controlled_initial_enrollment'`) and immediately transitions `enrollment_status` to `'enrolled'`.
- **Unlinking (`POST /api/v1/platform/auth/google/unlink`):** Marks the link unlinked with actor + reason, writes an immutable audit event, and immediately revokes all active sessions for that administrator.

---

## 5. Session Security, Refresh Rotation & Revocation

| Control | Implementation |
|---|---|
| **Session Cookies** | `cs_admin_session` (`Path=/`), `cs_admin_refresh` (`Path=/api/v1/platform/auth`), `cs_admin_oidc_tx` (`Path=/api/v1/platform/auth/google`): all `HttpOnly`, `SameSite=Lax` (or `SameSite=None; Secure; Partitioned` if `ADMIN_COOKIE_CROSS_SITE=true`), `Secure` in production/HTTPS. |
| **Response Caching** | All `/api/v1/platform/auth/*` responses set `Cache-Control: no-store, no-cache, must-revalidate, private`. |
| **CSRF Defense** | Cookie-authenticated `POST` endpoints validate `Origin` against request host / CORS allowlist or require `X-Requested-With`. |
| **Expiration** | Idle timeout (30 min default) + absolute lifetime (8 hours default), enforced server-side on every request. |
| **Refresh-Token Rotation** | `POST /api/v1/platform/auth/refresh` atomically marks the presented refresh token used and issues a successor within the same `token_family_id`. Presenting an already-used refresh token triggers `REFRESH_TOKEN_REUSE_DETECTED` and revokes the entire token family and session immediately. |
| **Immediate Revocation** | `POST /api/v1/platform/auth/logout`, `POST /api/v1/platform/auth/sessions/revoke`, and live Central IAM status checks (`suspended`/`revoked`) immediately invalidate both HTTP-only cookies and any short-lived session-bound `controlPlaneToken`. |
| **Least Privilege** | Restricted-privilege roles (e.g. `platform_auditor`) can establish Administration Plane sessions for permitted endpoints (such as `/platform/auth/audit`) without receiving `super_admin` privileges or accessing `authorizationMiddleware.platformAdministrator` routes. |

---

## 6. Immutable Audit Trail

All authentication and authorization lifecycle events are written to `control_plane.platform_admin_auth_audit_logs` (protected by Forced RLS `production.is_verified_control_plane_context()` and an append-only database trigger blocking `UPDATE`/`DELETE`):

- `google_sso_initiated`
- `google_auth_succeeded` / `google_auth_failed`
- `central_iam_authorized`
- `unauthorized_admin_access_attempt`
- `google_identity_linked` / `google_identity_unlinked`
- `refresh_token_rotated` / `refresh_token_reuse_detected`
- `logout` / `session_revoked`
- `suspicious_auth_transaction`

All `details` payloads pass through `sanitizeAuditDetails()` so tokens, authorization codes, and client secrets are never persisted.

---

## 7. Endpoint Inventory

Mounted on `unified-backend` under `/api/v1` and proxied same-origin by `curriculum-server`:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/v1/platform/auth/google/start` | Initiates OAuth 2.0 + PKCE S256 login for `curriculum_server` or `curriculum_flow` (`302` redirect or `?mode=json`). |
| `GET` | `/api/v1/platform/auth/google/callback` | Verifies callback, ID token, and per-surface Central IAM; issues first-party cookies (same-origin) or single-use opaque handoff code (cross-origin). |
| `GET` | `/api/v1/platform/auth/session` | Restores and validates the active administrative session (supports `?surface=curriculum_server\|curriculum_flow`). |
| `POST` | `/api/v1/platform/auth/handoff/create` | Issues a 60s single-use, origin- and surface-bound handoff code for authorized cross-surface navigation (`066_cross_surface_google_sso.sql`). |
| `POST` | `/api/v1/platform/auth/handoff/exchange` | Redeems a single-use handoff code on the target surface origin and sets first-party `HttpOnly` cookies linked via `central_session_group_id`. |
| `POST` | `/api/v1/platform/auth/refresh` | Rotates HTTP-only refresh token with reuse detection (revokes entire central session group on reuse). |
| `POST` | `/api/v1/platform/auth/logout` | Revokes sessions across all surfaces by default (`scope: 'all_surfaces'`) and clears cookies. |
| `POST` | `/api/v1/platform/auth/google/link/start` | Initiates explicit authenticated Google identity linking. |
| `POST` | `/api/v1/platform/auth/google/unlink` | Unlinks Google identity and revokes active sessions across all surfaces. |
| `POST` | `/api/v1/platform/auth/sessions/revoke` | Server-side revocation by `sessionId`, `targetCentralGroupId`, or `targetAdminId`. |
| `GET` | `/api/v1/platform/auth/audit` | Read-only correlated cross-surface audit log query (`super_admin` or `platform.audit.read`). |
