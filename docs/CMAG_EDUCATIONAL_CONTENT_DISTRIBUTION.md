# CMAG Educational Content Distribution (ECD) Upgrade

## 1. Architecture Overview

The **CMAG Educational Content Distribution (ECD)** upgrade extends Curriculum Server / Curriculum Flow's Central Messaging and Authentication Gateway (CMAG) so authorized teachers can deliver approved educational content (**Lesson Notes**, **F16 Lecture Notes**, and **F18 Student Lecture Notes publications**) directly to individual authorized students or verified guardians via **WhatsApp** (primary delivery channel).

### Non-Negotiable Architecture Boundaries

1. **Central Database Preservation**: All new tables live in the existing central Supabase PostgreSQL database (`production.*` and `control_plane.*`) via Migration `103_cmag_educational_content_distribution.sql`, enforcing strict Row-Level Security (`FORCE ROW LEVEL SECURITY`) and `prevent_tenant_column_change()` immutability triggers.
2. **Existing CMAG Regression Protection**: Platform OTP, tenant OTP, transactional alerts, emergency notices, and school broadcast campaigns remain untouched and fully operational.
3. **Private 1-to-1 WhatsApp Delivery Only**: CMAG ECD creates individual per-recipient outbox jobs (`notification_outbox`, `classification = 'educational_content'`). WhatsApp group messaging and unverified teacher-submitted phone numbers are strictly prohibited.
4. **Zero Fake Provider Delivery**: `TeachersSuiteContentService.distributeF18ViaWhatsApp` fails closed (`F18_CMAG_ECD_NOT_CONFIGURED`) unless wired to the real CMAG ECD dispatch port (`server.ts`).

---

## 2. Dual Independent Authorization Layers

Every distribution request and every scheduled/retried dispatch must independently pass **both** authorization layers:

- **Layer A — F18 Educational Publication Authority** (`TeachersSuiteContentService.validateF18PublicationForEcd` & `isStudentEligibleUnderF18`):
  - Publication exists, belongs to target `tenantId` and `schoolId`, is `published` (never `draft`, `withdrawn`, or `expired`), and matches the requested `publicationVersion`.
  - Authorizing teacher owns or holds delegated authority for the publication and active school affiliation.
  - Each target student is active in the authoritative school roster and matches the publication's class, subject, session, or explicit `authorizedStudentIds` scope.
- **Layer B — CMAG Messaging Execution Authority** (`CmagEducationalDistributionService.resolveStudentMessagingEligibility`):
  - Caller holds verified server-side session (Curriculum Flow RBAC JWT or F0 CSUID session bound to active school affiliation).
  - Tenant status is active and WhatsApp channel is enabled.
  - Destination phone number is resolved exclusively from verified `cmag_ecd_student_destinations` records (distinct `student` vs `guardian` ownership; minors default to verified authorized guardians).
  - Explicit, unrevoked NDPA educational WhatsApp consent exists in `cmag_ecd_consents` (mandatory guardian consent for minors; never inferred from enrollment).
  - Meta WhatsApp 24-hour customer-service window rules enforced (approved utility templates required outside the 24h window).

---

## 3. Supported Delivery Formats

| Format | Identifier | Delivery Mechanism |
|---|---|---|
| **Format A** | `whatsapp_formatted` | Structured WhatsApp summary (NDPA-sanitized) + signed revocable secure link (uses approved `edu_lesson_note_release` utility template outside 24h window). |
| **Format B** | `pdf_lesson_note` | Approved F18 PDF snapshot (`application/pdf`, verified `< 100 MB` Meta limit) delivered as WhatsApp document / template header document (`edu_lesson_note_pdf`). |
| **Format C** | `secure_learning_link` | Short-lived HMAC-SHA256 signed, student/guardian-bound, revocable Curriculum Flow learning URL (`/api/v1/f18/secure-link/:token`). |
| **Format D** | `multimedia_bundle` | Primary approved note + optional HTTPS supplementary diagrams/audio/PDFs (failures on optional media log warnings without failing the primary lesson note). |

---

## 4. Lifecycle Governance, Scheduling & Revocation

- **Scheduled Delivery**: Stores `scheduled_for` and defers dispatch in `notification_outbox`. Immediately prior to dispatch, `CmagDeliveryEngine` invokes `CmagEducationalDistributionService.revalidateBeforeDispatch(...)` to re-check F18 publication status, student enrollment, destination verification, NDPA consent, and distribution revocation.
- **Withdrawal & Revocation**: Withdrawing an F18 publication (`TeachersSuiteContentService.withdrawF18Publication`) automatically triggers `CmagEducationalDistributionService.handlePublicationWithdrawn(...)`, which:
  1. Blocks all new distributions immediately.
  2. Cancels queued/scheduled/retry outbox jobs before provider dispatch.
  3. Revokes all active signed secure learning links immediately (`410 Gone`).
  4. Writes an immutable entry to `production.cmag_ecd_revocations` recording that previously delivered WhatsApp messages cannot be recalled from recipient devices.

---

## 5. Meta WhatsApp Business Cloud API & CS-SCME Credential Governance

- **Primary Provider**: `meta_whatsapp` (`MetaWhatsAppProviderAdapter`) supports Graph API v21.0 text, document (`<= 100 MB`), image/audio media, approved utility templates with header documents, error-code classification (`190`, `130429`, `132001`, `131026`), `GET /api/v1/messaging/webhooks/meta_whatsapp` hub challenge verification, and `POST` `x-hub-signature-256` HMAC verification with idempotent replay protection.
- **CS-SCME Workload Identity**: `server/messaging/cmagScmeCredentials.ts` resolves Meta WhatsApp, Sendchamp, and Termii credentials through `ScmeService.authorizeAccess(...)` under workload identity `cmag-delivery-engine`, failing closed if unconfigured.

---

## 6. Infrastructure & External Configuration Change Proposal (Section 16)

> **Status**: **IMPLEMENTATION COMPLETE — EXTERNAL CONFIGURATION PENDING**. No live GCP, Cloud Run, DNS, Supabase, or Meta WhatsApp mutations were executed automatically.

### Required Human-Approved Rollout Steps

1. **Supabase PostgreSQL Migration `103`**:
   - Review `src/db/migrations/103_cmag_educational_content_distribution.sql` and rollback script `src/db/migrations/rollback/103_cmag_educational_content_distribution.down.sql`.
   - Apply via the authorized Cloud Build / Supabase migration pipeline (`npm run migrate:up`).
2. **Meta WhatsApp Business Account (WABA) Setup**:
   - Provision verified WhatsApp Business Account, Phone Number ID, System User permanent access token, App Secret, and Webhook Verify Token in Meta Developer Console.
   - Submit and obtain Meta approval for the 3 seeded utility templates in `control_plane.cmag_whatsapp_templates`:
     - `edu_lesson_note_release`
     - `edu_lesson_note_pdf`
     - `edu_lesson_note_secure_link`
   - Configure Meta webhook callback URL: `https://<backend-domain>/api/v1/messaging/webhooks/meta_whatsapp` subscribed to `messages` status updates.
3. **CS-SCME Secret Registration**:
   - Register the following keys in CS-SCME / GCP Secret Manager for the `unified-backend` workload identity:
     - `cmag.meta_whatsapp.access_token`
     - `cmag.meta_whatsapp.app_secret`
     - `cmag.meta_whatsapp.webhook_verify_token`
     - `cmag.meta_whatsapp.phone_number_id`
     - `cmag.meta_whatsapp.waba_id`
   - Set `CMAG_ECD_LINK_SIGNING_SECRET` (32+ byte random secret) and `CURRICULUM_FLOW_PUBLIC_URL=https://curriculumflow.com.ng` in Cloud Run secret bindings.
4. **Live Smoke Test**:
   - Trigger Meta webhook verification handshake (`GET /api/v1/messaging/webhooks/meta_whatsapp`).
   - Run one verified test student/guardian 1-to-1 delivery in staging and confirm `sent -> delivered -> read` receipt transitions.
