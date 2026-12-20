/**
 * Server-side Canonical Migration Registry Verification & Coverage Report Generator
 *
 * Bridges the pure shared Canonical Migration Registry (001–089) with actual disk
 * verification against src/db/migrations/, SHA-256 checksum computation, PostgreSQL 17
 * static compatibility verification, and full F0–F15 + F15-child coverage reporting.
 *
 * Strictly READ-ONLY: never executes SQL and never modifies historical migrations.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  CAMPUS_LOGISTICS_CAPABILITY_IDS,
  CANONICAL_FOUNDATION_ID,
  CANONICAL_SCHOOL_FEATURE_IDS,
  type CampusLogisticsCapabilityId,
  type CanonicalFeatureOrFoundationId
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import {
  CANONICAL_BASELINE_MIGRATION_VERSIONS,
  CANONICAL_MIGRATION_REGISTRY,
  CANONICAL_MIGRATION_REGISTRY_VERSION,
  getCanonicalMigrationEntry,
  getCanonicalMigrationsForChildCapability,
  getCanonicalMigrationsForFeature,
  resolveCanonicalMigrationClosure,
  type CanonicalMigrationEntry
} from '../../packages/shared-types/src/canonicalMigrationRegistry';

export {
  CANONICAL_BASELINE_MIGRATION_VERSIONS,
  CANONICAL_MIGRATION_REGISTRY,
  CANONICAL_MIGRATION_REGISTRY_VERSION,
  getCanonicalMigrationEntry,
  getCanonicalMigrationsForChildCapability,
  getCanonicalMigrationsForFeature,
  resolveCanonicalMigrationClosure
};
export type { CanonicalMigrationEntry };

export interface DiskMigrationVerificationEntry {
  readonly version: number;
  readonly filename: string;
  readonly existsOnDisk: boolean;
  readonly sha256Checksum: string | null;
  readonly sizeBytes: number;
  readonly postgresql17StaticCompatible: boolean;
  readonly postgresql17Warnings: readonly string[];
  readonly scope: CanonicalMigrationEntry['scope'];
  readonly databaseTarget: CanonicalMigrationEntry['databaseTarget'];
  readonly baselineRequired: boolean;
  readonly standaloneSchoolSafe: boolean;
}

export interface FeatureMigrationCoverageRow {
  readonly featureId: CanonicalFeatureOrFoundationId | `campus_logistics:${CampusLogisticsCapabilityId}`;
  readonly baselineMigrations: readonly number[];
  readonly featureSpecificMigrations: readonly number[];
  readonly transitiveDependencies: readonly number[];
  readonly totalOrderedMigrations: readonly number[];
  readonly missingOnDisk: readonly number[];
  readonly valid: boolean;
}

export interface F0ToF15MigrationCoverageReport {
  readonly registryVersion: string;
  readonly generatedAt: string;
  readonly migrationsDirectory: string;
  readonly totalRegistryMigrations: number;
  readonly totalDiskMigrations: number;
  readonly unregisteredDiskFiles: readonly string[];
  readonly missingRegistryFiles: readonly string[];
  readonly baselineMigrations: readonly number[];
  readonly features: readonly FeatureMigrationCoverageRow[];
  readonly childCapabilities: readonly FeatureMigrationCoverageRow[];
  readonly diskVerifications: readonly DiskMigrationVerificationEntry[];
  readonly allValid: boolean;
  readonly errors: readonly string[];
}

const PG17_INCOMPATIBLE_PATTERNS: ReadonlyArray<{ pattern: RegExp; note: string }> = [
  { pattern: /\bWITH\s+OIDS\b/i, note: 'WITH OIDS syntax was removed in PostgreSQL 12+ and is incompatible with PG17.' },
  { pattern: /\bCREATE\s+OPERATOR\s+CLASS\b.*\bRECHECK\b/i, note: 'Legacy RECHECK clause is incompatible with PG17.' }
];

export function generateF0ToF15MigrationCoverageReport(
  workspaceRoot = process.cwd()
): F0ToF15MigrationCoverageReport {
  const migrationsDir = path.join(workspaceRoot, 'src', 'db', 'migrations');
  const errors: string[] = [];

  const diskFiles = fs.existsSync(migrationsDir)
    ? fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort()
    : [];
  const diskSet = new Set(diskFiles);
  const registryFileSet = new Set(CANONICAL_MIGRATION_REGISTRY.map(m => m.filename));

  const unregisteredDiskFiles = diskFiles.filter(f => !registryFileSet.has(f));
  if (unregisteredDiskFiles.length > 0) {
    errors.push(
      `Unregistered migration files found on disk: [${unregisteredDiskFiles.join(', ')}].`
    );
  }

  const missingRegistryFiles: string[] = [];
  const diskVerifications: DiskMigrationVerificationEntry[] = [];

  for (const entry of CANONICAL_MIGRATION_REGISTRY) {
    const filePath = path.join(migrationsDir, entry.filename);
    const existsOnDisk = diskSet.has(entry.filename) && fs.existsSync(filePath);
    if (!existsOnDisk) {
      missingRegistryFiles.push(entry.filename);
      errors.push(`Registered migration '${entry.filename}' (v${entry.version}) is missing on disk.`);
      diskVerifications.push({
        version: entry.version,
        filename: entry.filename,
        existsOnDisk: false,
        sha256Checksum: null,
        sizeBytes: 0,
        postgresql17StaticCompatible: false,
        postgresql17Warnings: ['File missing on disk.'],
        scope: entry.scope,
        databaseTarget: entry.databaseTarget,
        baselineRequired: entry.baselineRequired,
        standaloneSchoolSafe: entry.standaloneSchoolSafe
      });
      continue;
    }

    const content = fs.readFileSync(filePath, 'utf8');
    const checksum = createHash('sha256').update(content).digest('hex');
    const pgWarnings: string[] = [];
    for (const check of PG17_INCOMPATIBLE_PATTERNS) {
      if (check.pattern.test(content)) {
        pgWarnings.push(check.note);
      }
    }
    if (pgWarnings.length > 0) {
      errors.push(`Migration '${entry.filename}' has PostgreSQL 17 static compatibility issues: ${pgWarnings.join(' ')}`);
    }

    diskVerifications.push({
      version: entry.version,
      filename: entry.filename,
      existsOnDisk: true,
      sha256Checksum: checksum,
      sizeBytes: Buffer.byteLength(content, 'utf8'),
      postgresql17StaticCompatible: pgWarnings.length === 0,
      postgresql17Warnings: pgWarnings,
      scope: entry.scope,
      databaseTarget: entry.databaseTarget,
      baselineRequired: entry.baselineRequired,
      standaloneSchoolSafe: entry.standaloneSchoolSafe
    });
  }

  const diskValidByVersion = new Map(
    diskVerifications.map(v => [v.version, v.existsOnDisk && v.postgresql17StaticCompatible])
  );

  const allFeatures: CanonicalFeatureOrFoundationId[] = [
    CANONICAL_FOUNDATION_ID,
    ...CANONICAL_SCHOOL_FEATURE_IDS
  ];

  const features: FeatureMigrationCoverageRow[] = allFeatures.map(featureId => {
    const closure = resolveCanonicalMigrationClosure({
      features: [featureId],
      standaloneSchoolDatabaseOnly: true
    });
    const missingOnDisk = closure.orderedMigrations.filter(v => !diskValidByVersion.get(v));
    const direct = getCanonicalMigrationsForFeature(featureId);
    const valid = direct.length > 0 && missingOnDisk.length === 0;
    if (!valid) {
      errors.push(
        `Feature '${featureId}' migration coverage invalid (direct=[${direct.join(',')}], missing=[${missingOnDisk.join(',')}]).`
      );
    }
    return {
      featureId,
      baselineMigrations: closure.baselineMigrations,
      featureSpecificMigrations: direct,
      transitiveDependencies: closure.transitiveDependencyMigrations,
      totalOrderedMigrations: closure.orderedMigrations,
      missingOnDisk,
      valid
    };
  });

  const childCapabilities: FeatureMigrationCoverageRow[] = CAMPUS_LOGISTICS_CAPABILITY_IDS.map(capId => {
    const closure = resolveCanonicalMigrationClosure({
      features: ['campus_logistics'],
      childCapabilities: [capId],
      standaloneSchoolDatabaseOnly: true
    });
    const missingOnDisk = closure.orderedMigrations.filter(v => !diskValidByVersion.get(v));
    const direct = getCanonicalMigrationsForChildCapability(capId);
    const valid = direct.length > 0 && missingOnDisk.length === 0;
    if (!valid) {
      errors.push(
        `Child capability 'campus_logistics:${capId}' migration coverage invalid (direct=[${direct.join(',')}], missing=[${missingOnDisk.join(',')}]).`
      );
    }
    return {
      featureId: `campus_logistics:${capId}` as const,
      baselineMigrations: closure.baselineMigrations,
      featureSpecificMigrations: direct,
      transitiveDependencies: closure.transitiveDependencyMigrations,
      totalOrderedMigrations: closure.orderedMigrations,
      missingOnDisk,
      valid
    };
  });

  return {
    registryVersion: CANONICAL_MIGRATION_REGISTRY_VERSION,
    generatedAt: new Date().toISOString(),
    migrationsDirectory: migrationsDir,
    totalRegistryMigrations: CANONICAL_MIGRATION_REGISTRY.length,
    totalDiskMigrations: diskFiles.length,
    unregisteredDiskFiles,
    missingRegistryFiles,
    baselineMigrations: CANONICAL_BASELINE_MIGRATION_VERSIONS,
    features,
    childCapabilities,
    diskVerifications,
    allValid: errors.length === 0,
    errors
  };
}
