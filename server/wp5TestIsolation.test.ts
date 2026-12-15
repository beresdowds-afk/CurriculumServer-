import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAuditLedgerTestSuite } from './serverAuditLedgerTests';
import { runNerdcUpdateTestSuite } from './serverNerdcUpdateTests';
import { UnifiedConnectivityTestSuite } from './unifiedConnectivityTests';
import { HomepageEngineManager } from './homepageEngineManager';
import { ServerSchoolManager } from './serverSchoolManager';
import { CustomerOnboardingManager } from './customerOnboardingManager';
import { SchoolGovernanceManager } from './schoolGovernanceManager';
import { CostGovernanceManager } from './costGovernanceManager';
import { InstanceLifecycleManager } from './instanceLifecycleManager';
import { ProductionHardeningEngine } from './productionHardeningEngine';
import { ServerAcademicPersistenceEngine } from './serverAcademicPersistence';
import { InterSchoolTransferManager } from './interSchoolTransferManager';
import { ServerNerdcUpdateManager } from './serverNerdcUpdateManager';

const REPO_DATA_DIR = path.join(process.cwd(), 'data');

function snapshotDirectoryTree(dir: string): Map<string, string> {
  const snapshot = new Map<string, string>();
  if (!fs.existsSync(dir)) return snapshot;

  const walk = (current: string) => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      const relPath = path.relative(dir, fullPath);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
        snapshot.set(relPath, hash);
      }
    }
  };

  walk(dir);
  return snapshot;
}

test('WP5 Workstream A: Isolated managers write exclusively inside os.tmpdir() and leave repository data/ untouched', () => {
  const before = snapshotDirectoryTree(REPO_DATA_DIR);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp5-isolated-managers-'));

  try {
    const schoolMgr = new ServerSchoolManager({ baseDir: tmpDir });
    const govMgr = new SchoolGovernanceManager({ baseDir: path.join(tmpDir, 'governance') });
    const onboardingMgr = new CustomerOnboardingManager({
      persistenceFile: path.join(tmpDir, 'demo', 'universal_instances.json'),
      schoolGovernance: govMgr
    });
    const homepageMgr = new HomepageEngineManager({
      baseDir: tmpDir,
      schoolManager: schoolMgr,
      customerOnboarding: onboardingMgr,
      schoolGovernance: govMgr
    });
    const costMgr = new CostGovernanceManager({ baseDir: tmpDir });
    const lifecycleMgr = new InstanceLifecycleManager({ baseDir: tmpDir, schoolManager: schoolMgr });
    const hardeningMgr = new ProductionHardeningEngine({ baseDir: tmpDir });
    const academicMgr = new ServerAcademicPersistenceEngine({ baseDir: path.join(tmpDir, 'academic') });
    const transferMgr = new InterSchoolTransferManager({ baseDir: path.join(tmpDir, 'transfers') });
    const nerdcMgr = new ServerNerdcUpdateManager({ baseDir: path.join(tmpDir, 'curriculum') });

    // Perform representative writes across every isolated manager
    homepageMgr.saveDraft(
      'tenant-apex-01',
      {
        templateId: 'premium_academic'
      },
      'wp5@test.local'
    );
    costMgr.recordUsageTelemetry('inst_greenwood_002', { apiRequests: 50 });
    lifecycleMgr.transitionState('inst_greenwood_002', 'degraded', 'WP5 isolation check', 'wp5-test');
    hardeningMgr.executeWithIdempotency('wp5-iso-idemp-1', () => ({ ok: true }));
    academicMgr.addReviewRecord({
      targetType: 'textbook',
      targetId: 'tb-jss1-math-v1',
      reviewerId: 'rev-wp5',
      reviewerName: 'WP5 Reviewer',
      reviewerRole: 'academic_reviewer',
      status: 'under_review',
      notes: 'WP5 isolated review record'
    });
    transferMgr.submitTransfer({
      studentName: 'WP5 Student',
      currentClass: 'SS 2',
      targetSchoolName: 'Target Academy',
      previousSchoolName: 'Previous Academy',
      previousSchoolState: 'Lagos',
      reasonForTransfer: 'Relocation',
      parentPhone: '+2348011112222',
      parentEmail: 'parent@wp5.test'
    });
    nerdcMgr.ingestDocument({
      sourceId: 'src-nerdc-math-sss',
      buffer: Buffer.from(JSON.stringify({ wp5: true }), 'utf8'),
      originalFileName: 'wp5_isolation.json',
      sourceUrlOrOrigin: 'wp5:test'
    });

    // Confirm writes occurred inside tmpDir
    assert.equal(fs.existsSync(path.join(tmpDir, 'homepage_configurations.json')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'cost_governance_records.json')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'governed_instances.json')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'idempotency_keys.json')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'academic', 'reviews.json')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'transfers', 'inter_school_transfers.json')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'curriculum', 'evidence', 'manifest.json')), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  assert.equal(fs.existsSync(tmpDir), false, 'Temp directory must be removed after test completion');
  const after = snapshotDirectoryTree(REPO_DATA_DIR);
  assert.deepEqual(after, before, 'Repository data/ directory must remain byte-for-byte identical');
});

test('WP5 Workstream A: Parallel execution of audit, NERDC, and unified connectivity suites is collision-free and leaves data/ clean', async () => {
  const before = snapshotDirectoryTree(REPO_DATA_DIR);

  const [auditRunA, auditRunB, nerdcRunA, nerdcRunB] = await Promise.all([
    runAuditLedgerTestSuite(),
    runAuditLedgerTestSuite(),
    runNerdcUpdateTestSuite(),
    runNerdcUpdateTestSuite()
  ]);

  const connectivityRunA = UnifiedConnectivityTestSuite.runAllTests();
  const connectivityRunB = UnifiedConnectivityTestSuite.runAllTests();

  assert.equal(auditRunA.length, 10);
  assert.equal(auditRunB.length, 10);
  assert.equal(auditRunA.every(r => r.passed), true);
  assert.equal(auditRunB.every(r => r.passed), true);

  assert.equal(nerdcRunA.length, 13);
  assert.equal(nerdcRunB.length, 13);
  assert.equal(nerdcRunA.every(r => r.passed), true);
  assert.equal(nerdcRunB.every(r => r.passed), true);

  assert.equal(connectivityRunA.totalTests, connectivityRunB.totalTests);
  assert.equal(connectivityRunA.passCount, connectivityRunB.passCount);

  const after = snapshotDirectoryTree(REPO_DATA_DIR);
  assert.deepEqual(after, before, 'Parallel suite runs must not create, modify, or delete any file under repo data/');
});

test('WP5 Workstream A: Cleanup removes temporary directories even when an error is thrown inside the test body', () => {
  let leakedPath = '';

  assert.throws(() => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp5-cleanup-on-throw-'));
    leakedPath = tmpDir;
    try {
      const mgr = new ServerSchoolManager({ baseDir: tmpDir });
      assert.ok(mgr.getTenants().length > 0);
      throw new Error('SIMULATED_TEST_FAILURE');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, /SIMULATED_TEST_FAILURE/);

  assert.ok(leakedPath.startsWith(os.tmpdir()));
  assert.equal(fs.existsSync(leakedPath), false, 'Temp directory must be cleaned up on failure');
});
