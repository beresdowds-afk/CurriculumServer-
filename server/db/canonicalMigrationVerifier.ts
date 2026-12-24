/**
 * Canonical Migration Completeness & Integrity Verifier (DB-02)
 *
 * Dynamically derives the authoritative expected migration inventory from
 * `src/db/migrations/` (NEVER using hardcoded migration count ceilings like 088)
 * and verifies complete migration state before any database is marked READY:
 *   1. All expected migrations exist in canonical sequential order
 *   2. Every expected migration is applied (`status === 'applied'`)
 *   3. Zero pending migrations
 *   4. Zero failed migrations
 *   5. Zero partially applied / running migrations
 *   6. Zero duplicate migration entries
 *   7. 100% SHA-256 checksum match against canonical repository SQL files
 *   8. Contiguous migration sequence ordering (zero sequence gaps)
 *   9. Zero unexpected / rogue migrations
 *  10. Schema version matches expected application schema compatibility version
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import { discoverMigrations } from './migrations';

export interface ExpectedMigrationEntry {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
}

export interface AppliedMigrationRecord {
  readonly version: number;
  readonly name?: string;
  readonly checksum?: string;
  readonly status?: 'applied' | 'running' | 'failed' | 'pending';
}

export interface CanonicalMigrationInventory {
  readonly migrationsDir: string;
  readonly migrations: readonly ExpectedMigrationEntry[];
  readonly count: number;
  readonly highestVersion: number;
  readonly inventorySha256: string;
}

export interface CompleteMigrationVerificationChecks {
  readonly expectedInventoryPresent: boolean;
  readonly allExpectedApplied: boolean;
  readonly zeroPending: boolean;
  readonly zeroFailed: boolean;
  readonly zeroPartiallyApplied: boolean;
  readonly zeroDuplicateEntries: boolean;
  readonly checksumsMatch: boolean;
  readonly orderingConsistent: boolean;
  readonly zeroUnexpectedMigrations: boolean;
  readonly schemaVersionCompatible: boolean;
}

export interface MigrationChecksumMismatch {
  readonly version: number;
  readonly expectedChecksum: string;
  readonly actualChecksum: string | null;
}

export interface CompleteMigrationVerificationResult {
  readonly verified: boolean;
  readonly checks: CompleteMigrationVerificationChecks;
  readonly expectedCount: number;
  readonly appliedCount: number;
  readonly highestExpectedVersion: number;
  readonly highestAppliedVersion: number | null;
  readonly applicationSchemaVersion: number;
  readonly missingVersions: readonly number[];
  readonly pendingVersions: readonly number[];
  readonly failedVersions: readonly number[];
  readonly runningVersions: readonly number[];
  readonly duplicateVersions: readonly number[];
  readonly unexpectedVersions: readonly number[];
  readonly checksumMismatches: readonly MigrationChecksumMismatch[];
  readonly sequenceGaps: readonly number[];
  readonly failureReasons: readonly string[];
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function getDefaultMigrationsDir(): string {
  return path.join(process.cwd(), 'src', 'db', 'migrations');
}

export async function loadCanonicalMigrationInventory(
  migrationsDir: string = getDefaultMigrationsDir()
): Promise<CanonicalMigrationInventory> {
  const discovered = await discoverMigrations(migrationsDir);
  const migrations: ExpectedMigrationEntry[] = discovered.map((m) => ({
    version: m.version,
    name: m.name,
    checksum: m.checksum
  }));
  const inventorySha256 = createHash('sha256')
    .update(JSON.stringify(migrations.map((m) => [m.version, m.name, m.checksum])))
    .digest('hex');

  return {
    migrationsDir,
    migrations,
    count: migrations.length,
    highestVersion: migrations.length > 0 ? migrations[migrations.length - 1].version : 0,
    inventorySha256
  };
}

export function verifyCompleteMigrationEvidence(input: {
  expectedMigrations: readonly ExpectedMigrationEntry[];
  appliedMigrations?: readonly AppliedMigrationRecord[];
  migrationVersions?: readonly number[];
  pendingVersions?: readonly number[];
  failedVersions?: readonly number[];
  runningVersions?: readonly number[];
  applicationSchemaVersion?: number;
  allowedSubsetVersions?: readonly number[];
}): CompleteMigrationVerificationResult {
  const failureReasons: string[] = [];

  // Build expected set (either full canonical chain or explicitly authorized subset)
  const expectedList = [...input.expectedMigrations].sort((a, b) => a.version - b.version);
  const expectedTargetList =
    input.allowedSubsetVersions && input.allowedSubsetVersions.length > 0
      ? expectedList.filter((m) => input.allowedSubsetVersions!.includes(m.version))
      : expectedList;

  const expectedByVersion = new Map<number, ExpectedMigrationEntry>();
  let expectedInventoryValid = expectedTargetList.length > 0;
  for (let i = 0; i < expectedTargetList.length; i += 1) {
    const entry = expectedTargetList[i];
    if (
      !Number.isSafeInteger(entry.version) ||
      entry.version < 1 ||
      !SHA256_HEX_RE.test(entry.checksum) ||
      expectedByVersion.has(entry.version)
    ) {
      expectedInventoryValid = false;
    }
    if (!input.allowedSubsetVersions && entry.version !== i + 1) {
      expectedInventoryValid = false;
    }
    expectedByVersion.set(entry.version, entry);
  }
  if (!expectedInventoryValid) {
    failureReasons.push('Canonical expected migration inventory is empty, non-sequential, or contains invalid checksums.');
  }

  const highestExpectedVersion =
    expectedTargetList.length > 0 ? expectedTargetList[expectedTargetList.length - 1].version : 0;
  const applicationSchemaVersion = input.applicationSchemaVersion ?? highestExpectedVersion;

  // Normalize applied records — reject bare version arrays without checksum evidence!
  const appliedRecords: AppliedMigrationRecord[] = input.appliedMigrations
    ? [...input.appliedMigrations]
    : (input.migrationVersions ?? []).map((version) => ({
        version,
        status: 'applied' as const
      }));

  const seenVersions = new Set<number>();
  const duplicateVersionsSet = new Set<number>();
  const appliedByVersion = new Map<number, AppliedMigrationRecord>();
  const pendingSet = new Set<number>(input.pendingVersions ?? []);
  const failedSet = new Set<number>(input.failedVersions ?? []);
  const runningSet = new Set<number>(input.runningVersions ?? []);
  const unexpectedVersionsSet = new Set<number>();

  for (const rec of appliedRecords) {
    if (!Number.isSafeInteger(rec.version) || rec.version < 1) {
      failureReasons.push(`Invalid migration version entry encountered: ${String(rec.version)}.`);
      continue;
    }
    if (seenVersions.has(rec.version)) {
      duplicateVersionsSet.add(rec.version);
    } else {
      seenVersions.add(rec.version);
    }

    const status = rec.status ?? 'applied';
    if (status === 'pending') {
      pendingSet.add(rec.version);
    } else if (status === 'failed') {
      failedSet.add(rec.version);
    } else if (status === 'running') {
      runningSet.add(rec.version);
    } else if (status === 'applied') {
      appliedByVersion.set(rec.version, rec);
    } else {
      failureReasons.push(`Unknown migration status '${String(status)}' for version ${rec.version}.`);
    }

    if (!expectedByVersion.has(rec.version)) {
      unexpectedVersionsSet.add(rec.version);
    }
  }

  const missingVersions: number[] = [];
  const checksumMismatches: MigrationChecksumMismatch[] = [];
  const sequenceGaps: number[] = [];

  for (const expected of expectedTargetList) {
    const applied = appliedByVersion.get(expected.version);
    if (!applied) {
      missingVersions.push(expected.version);
      if (!failedSet.has(expected.version) && !runningSet.has(expected.version)) {
        pendingSet.add(expected.version);
      }
      continue;
    }
    if (!applied.checksum || !SHA256_HEX_RE.test(applied.checksum) || applied.checksum !== expected.checksum) {
      checksumMismatches.push({
        version: expected.version,
        expectedChecksum: expected.checksum,
        actualChecksum: applied.checksum ?? null
      });
    }
  }

  // Detect ordering gaps: any expected version lower than highestAppliedVersion that is missing
  const appliedSortedVersions = [...appliedByVersion.keys()].sort((a, b) => a - b);
  const highestAppliedVersion =
    appliedSortedVersions.length > 0 ? appliedSortedVersions[appliedSortedVersions.length - 1] : null;
  if (highestAppliedVersion !== null) {
    for (const expected of expectedTargetList) {
      if (expected.version < highestAppliedVersion && !appliedByVersion.has(expected.version)) {
        sequenceGaps.push(expected.version);
      }
    }
  }

  const pendingVersions = [...pendingSet].sort((a, b) => a - b);
  const failedVersions = [...failedSet].sort((a, b) => a - b);
  const runningVersions = [...runningSet].sort((a, b) => a - b);
  const duplicateVersions = [...duplicateVersionsSet].sort((a, b) => a - b);
  const unexpectedVersions = [...unexpectedVersionsSet].sort((a, b) => a - b);

  if (missingVersions.length > 0) {
    failureReasons.push(`Missing expected applied migrations (${missingVersions.length}): ${missingVersions.slice(0, 10).join(', ')}${missingVersions.length > 10 ? '...' : ''}`);
  }
  if (pendingVersions.length > 0) {
    failureReasons.push(`Pending migrations remain unapplied (${pendingVersions.length}): ${pendingVersions.slice(0, 10).join(', ')}${pendingVersions.length > 10 ? '...' : ''}`);
  }
  if (failedVersions.length > 0) {
    failureReasons.push(`Failed migrations detected: ${failedVersions.join(', ')}`);
  }
  if (runningVersions.length > 0) {
    failureReasons.push(`Partially applied (running) migrations detected: ${runningVersions.join(', ')}`);
  }
  if (duplicateVersions.length > 0) {
    failureReasons.push(`Duplicate migration version entries detected: ${duplicateVersions.join(', ')}`);
  }
  if (checksumMismatches.length > 0) {
    failureReasons.push(
      `Migration SHA-256 checksum mismatches detected on ${checksumMismatches.length} migration(s): ${checksumMismatches
        .slice(0, 5)
        .map((m) => m.version)
        .join(', ')}`
    );
  }
  if (sequenceGaps.length > 0) {
    failureReasons.push(`Migration sequence gaps detected prior to version ${highestAppliedVersion}: ${sequenceGaps.join(', ')}`);
  }
  if (unexpectedVersions.length > 0) {
    failureReasons.push(`Unexpected migration versions not present in canonical repository inventory: ${unexpectedVersions.join(', ')}`);
  }

  const schemaVersionCompatible =
    expectedInventoryValid &&
    highestAppliedVersion !== null &&
    highestAppliedVersion === applicationSchemaVersion &&
    highestAppliedVersion === highestExpectedVersion;

  if (!schemaVersionCompatible) {
    failureReasons.push(
      `Schema version mismatch: applied=${String(highestAppliedVersion)}, expected=${highestExpectedVersion}, applicationSchemaVersion=${applicationSchemaVersion}.`
    );
  }

  const checks: CompleteMigrationVerificationChecks = {
    expectedInventoryPresent: expectedInventoryValid,
    allExpectedApplied: expectedInventoryValid && missingVersions.length === 0,
    zeroPending: pendingVersions.length === 0,
    zeroFailed: failedVersions.length === 0,
    zeroPartiallyApplied: runningVersions.length === 0,
    zeroDuplicateEntries: duplicateVersions.length === 0,
    checksumsMatch: expectedInventoryValid && checksumMismatches.length === 0 && missingVersions.length === 0,
    orderingConsistent: sequenceGaps.length === 0 && missingVersions.length === 0,
    zeroUnexpectedMigrations: unexpectedVersions.length === 0,
    schemaVersionCompatible
  };

  const verified = Object.values(checks).every(Boolean) && failureReasons.length === 0;

  return {
    verified,
    checks,
    expectedCount: expectedTargetList.length,
    appliedCount: appliedByVersion.size,
    highestExpectedVersion,
    highestAppliedVersion,
    applicationSchemaVersion,
    missingVersions,
    pendingVersions,
    failedVersions,
    runningVersions,
    duplicateVersions,
    unexpectedVersions,
    checksumMismatches,
    sequenceGaps,
    failureReasons
  };
}
