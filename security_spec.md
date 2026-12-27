# Firestore Security Specification (Phase 0 — Payload-First Security TDD)

## 1. Core Data Invariants
1. **Global Default Deny:** All paths not explicitly matched are denied for read and write.
2. **Master Gate Membership:** Subcollections under `/schools/{schoolId}/...` verify parent school existence via `exists()` / `get()` and active membership via `/schools/{schoolId}/members/$(request.auth.uid)`. Revoking membership immediately revokes all subcollection access.
3. **Strict PII Isolation:** Emails, phone numbers, and staff codes reside exclusively in `/users/{userId}/private/{docId}` and are readable/writable only by `request.auth.uid == userId` or verified platform admin.
4. **Zero-Trust Identity & Email Verification:** Standard writes require `request.auth != null && request.auth.token.email_verified == true`. Owner/author UID fields MUST match `request.auth.uid` on create and remain immutable on update.
5. **Temporal Integrity:** `createdAt == request.time` on create; `updatedAt == request.time` on create and update; `createdAt` is immutable on update.
6. **Terminal State Locking:** `SchoolWorkspace.status == 'archived'`, `StaffAttendanceRecord.status == 'CLOSED'`, and `TeacherAssignmentRecord.status == 'archived'` block non-admin mutations.
7. **Anti-Update-Gap & Shadow Field Defense:** Every `create` enforces `hasAll` + `hasOnly` and every `update` wraps `isValid[Entity](incoming())` around action-scoped `affectedKeys().hasOnly(...)` allowlists.

## 2. The "Dirty Dozen" Adversarial Payloads (Must Return PERMISSION_DENIED)
1. **Unauthenticated Read/Write:** Request with `request.auth == null` targeting `/schools/school-1/attendanceRecords/rec-1`.
2. **Unverified Email Spoof:** Request with `email == 'adebayoolusola39@gmail.com'` and `email_verified == false` attempting admin write to `/admins/attacker`.
3. **Self-Assigned Admin Escalation:** Non-admin user creating `/admins/{ownUid}` with `{ uid: ownUid, grantedBy: ownUid }`.
4. **Shadow Field Injection on Create:** Creating `/users/{uid}` with extra ghost field `isAdmin: true` or `role: 'superadmin'`.
5. **Identity Spoofing on Create:** User A creating `/schools/school-1/assignments/a1` with `authorUid: 'user-b'`.
6. **ID Poisoning (Denial of Wallet):** Document ID exceeding 128 chars or containing invalid characters (`../inject`).
7. **Oversized String Value Poisoning:** Updating `title` on an assignment with a 2000-character string (violates `maxLength: 180`).
8. **Cross-User PII Leak:** User B attempting `get` on `/users/user-a/private/profile`.
9. **Blanket List Query Scraping:** Non-owner attempting unfiltered `list` on `/schools/school-1/attendanceRecords` where `resource.data.teacherUid != request.auth.uid`.
10. **Client-Forged Timestamp:** Creating a document with backdated `createdAt: '2020-01-01T00:00:00Z'` instead of `request.time`.
11. **Immutable Field Tampering:** Updating `ownerId`, `schoolId`, or `createdAt` on an existing `/schools/{schoolId}` or `/assignments/{assignmentId}` document.
12. **Terminal State Bypass:** Non-admin attempting to update a `StaffAttendanceRecord` whose existing `status` is `'CLOSED'` or an assignment whose existing `status` is `'archived'`.
