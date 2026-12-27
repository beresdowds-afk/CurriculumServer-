import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();
const BLUEPRINT = JSON.parse(fs.readFileSync(path.join(ROOT, 'firebase-blueprint.json'), 'utf8')) as {
  entities: Record<string, { properties: Record<string, { maxLength?: number; pattern?: string }>; required?: string[] }>;
  firestore: Record<string, { schema: { $ref: string }; description: string }>;
};

function readActiveRules(): string {
  const prodPath = path.join(ROOT, 'firestore.rules');
  const draftPath = path.join(ROOT, 'DRAFT_firestore.rules');
  return fs.readFileSync(fs.existsSync(prodPath) ? prodPath : draftPath, 'utf8');
}

test('Dirty Dozen 1–3: Global default-deny, email_verified gate, and admin anti-escalation', () => {
  const rules = readActiveRules();
  assert.match(rules, /rules_version\s*=\s*'2';/);
  assert.match(rules, /match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;\s*\}/);
  assert.match(rules, /request\.auth\.token\.email_verified == true/);
  assert.match(rules, /match \/admins\/\{adminUid\}[\s\S]*allow create:[\s\S]*isAdmin\(\)/);
});

test('Dirty Dozen 4–7: Shadow-field hasOnly gates, identity matching, isValidId poisoning guard, and maxLength bounds', () => {
  const rules = readActiveRules();
  assert.match(rules, /function isValidId\(id\)[\s\S]*id\.size\(\) <= 128[\s\S]*\^\[a-zA-Z0-9_\\\\-\]\+\$/);
  assert.match(rules, /isValidUserPublicProfile[\s\S]*data\.keys\(\)\.hasOnly/);
  assert.match(rules, /isValidTeacherAssignmentRecord[\s\S]*data\.title\.size\(\) <= 180/);
  assert.match(rules, /isValidStaffAttendanceRecord[\s\S]*data\.note\.size\(\) <= 500/);
  assert.match(rules, /incoming\(\)\.authorUid == request\.auth\.uid/);
});

test('Dirty Dozen 8–9: Split-collection PII isolation and resource.data enforcement on allow list', () => {
  const rules = readActiveRules();
  assert.match(rules, /match \/private\/\{docId\}[\s\S]*allow get:[\s\S]*isOwner\(userId\) \|\| isAdmin\(\)/);
  assert.doesNotMatch(rules, /allow list:\s*if\s*isSignedIn\(\);/);
  assert.match(rules, /resource\.data\.teacherUid == request\.auth\.uid/);
  assert.match(rules, /resource\.data\.authorUid == request\.auth\.uid/);
});

test('Dirty Dozen 10–12: Strict server request.time, immutable fields, and terminal state locking', () => {
  const rules = readActiveRules();
  assert.match(rules, /incoming\(\)\.createdAt == request\.time/);
  assert.match(rules, /incoming\(\)\.updatedAt == request\.time/);
  assert.match(rules, /incoming\(\)\.createdAt == existing\(\)\.createdAt/);
  assert.match(rules, /incoming\(\)\.ownerId == existing\(\)\.ownerId/);
  assert.match(rules, /existing\(\)\.status != 'CLOSED'/);
  assert.match(rules, /existing\(\)\.status != 'archived'/);
});

test('Blueprint completeness: every collection in firebase-blueprint.json is matched in rules', () => {
  const rules = readActiveRules();
  const requiredSegments = [
    'match /admins/{adminUid}',
    'match /users/{userId}',
    'match /private/{docId}',
    'match /schools/{schoolId}',
    'match /members/{memberId}',
    'match /attendanceRecords/{recordId}',
    'match /assignments/{assignmentId}',
  ];
  for (const seg of requiredSegments) {
    assert.ok(rules.includes(seg), `Missing rule match block: ${seg}`);
  }
  assert.equal(Object.keys(BLUEPRINT.firestore).length, 7);
});
