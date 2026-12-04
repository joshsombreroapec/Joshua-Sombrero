# Firestore Security Specification — Power Water Group Web App

## 1. Data Invariants
1. Every document in `/jo_approvals/{approvalId}` must be keyed by an alphanumeric/dash/underscore ID (`^[a-zA-Z0-9_\-]+$`, max 160 chars) and contain strictly the 11 allowlisted fields defined in `firebase-blueprint.json`.
2. Only verified (`email_verified == true`), authorized PWG approvers (`joshsombrero.apec@gmail.com`, `jsombrero19@gmail.com`, `jmerquiado@gmail.com`, `jmerquiado.apec@gmail.com`) may read, create, update, or delete `/jo_approvals/{approvalId}` documents, or read/write `/app_config/jo_source`.
3. On creation, `approvedByUid` MUST match `request.auth.uid`, `status` MUST equal `'APPROVED'`, and `createdAt == request.time && updatedAt == request.time`.
4. On update, `spreadsheetId`, `region`, `joNo`, and `createdAt` are immutable, `updatedAt == request.time`, and only explicit action field sets (`syncedToGoogleSheet`, `targetColumn`, `rowNumber`, `updatedAt`, or `approvedByName` by the original approver / admin) may change.
5. List queries on `/jo_approvals` MUST evaluate `resource.data.status == 'APPROVED'` without calling `get()` or `exists()`.
6. `/admins/{userId}` denies all client writes (`allow write: if false;`) to prevent privilege escalation.

## 2. Adversarial Test Payloads ("Dirty Dozen")
1. **Unauthenticated read/write**: `request.auth == null` -> `PERMISSION_DENIED`.
2. **Unverified email spoofing**: `request.auth.token.email == 'joshsombrero.apec@gmail.com'`, `email_verified == false` -> `PERMISSION_DENIED`.
3. **Unauthorized email user**: `request.auth.token.email == 'intruder@example.com'`, `email_verified == true` -> `PERMISSION_DENIED`.
4. **Shadow/ghost field injection**: Creating `/jo_approvals/id1` with extra `isAdmin: true` field -> `PERMISSION_DENIED`.
5. **Identity spoofing on create**: Setting `approvedByUid` to another user's UID -> `PERMISSION_DENIED`.
6. **Document ID poisoning**: Using `approvalId` with special characters or length > 160 -> `PERMISSION_DENIED`.
7. **Status manipulation / invalid enum**: Setting `status: 'REJECTED'` or `'ADMIN'` -> `PERMISSION_DENIED`.
8. **Timestamp forgery**: Setting `createdAt` or `updatedAt` to a past timestamp instead of `request.time` -> `PERMISSION_DENIED`.
9. **Immutable field mutation on update**: Attempting to change `joNo`, `region`, `spreadsheetId`, or `createdAt` -> `PERMISSION_DENIED`.
10. **Oversized string poisoning**: Sending a 500KB string in `joNo` or `approvedByName` -> `PERMISSION_DENIED`.
11. **Unbounded/blanket list query bypass**: Querying `/jo_approvals` without filtering `status == 'APPROVED'` -> `PERMISSION_DENIED`.
12. **Self-assigned admin escalation**: Writing `/admins/$(request.auth.uid)` from client SDK -> `PERMISSION_DENIED`.
