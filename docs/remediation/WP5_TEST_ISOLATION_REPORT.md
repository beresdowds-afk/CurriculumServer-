# WP5 Test Isolation Report (Workstream A)

- **Workstream**: WP5 Workstream A — Test Filesystem Isolation & Zero `data/` Mutation
- **Repository**: `beresdowds-afk/CurriculumServer-`
- **Provenance**: Original baseline `d0f9fab2795029c2a9b0a81da19b7b9835209655`; reported GitHub `origin/main` `6c6062e01f6048bdb7d01f79fe4f51f70e6ba206` (includes WP4 + WP5 Wave-1); historical local WP4 commit `86f7635c6ac8bf2dd777b6903918beb672db1bd6` was not pushed to remote; verified across WP5 Wave-2 + Part A post-implementation remediation.
- **Verification Status**: **PASS — `data/` 100% Byte-for-Byte Immutable Across Full `npm test` and `npm run test:coverage`**

---

## 1. Root Causes Identified & Eliminated

During the WP4 closure audit, running the test suites mutated tracked JSON files and created untracked artifacts inside repository `data/`. WP5 audited every manager, storage provider, and test file and resolved all sources of repo-tree test side effects:

1. **Global Singleton File-Backed Managers**: `ServerSchoolManager`, `SchoolGovernanceManager`, `CustomerOnboardingManager`, `HomepageEngineManager`, `CostGovernanceManager`, `InstanceLifecycleManager`, `ProductionHardeningEngine`, `ServerAcademicPersistenceEngine`, `InterSchoolTransferManager`, and `ServerNerdcUpdateManager` previously hardcoded `process.cwd()/data/...` paths without dependency-injection constructor options.
2. **Circular Singleton Fallback (`SchoolGovernanceManager` <-> `CustomerOnboardingManager`)**: Even when tests constructed isolated `CustomerOnboardingManager` instances, `SchoolGovernanceManager.getOrCreateHierarchy()` fell back to the global `customerOnboardingManager` singleton and wrote `data/demo/universal_instances.json`. Fixed by adding `SchoolGovernanceManager.bindCustomerOnboarding(manager)` and invoking it automatically when `CustomerOnboardingManager` receives `options.schoolGovernance`.
3. **CMAG Delivery Bridge Default Singletons**: `CmagDeliveryEngine` previously defaulted to global `CommercialPlatformEngine` and `PaygServiceBillingEngine` singletons during messaging tests, mutating `data/commercial_billing_registry.json` and `data/payments/`. Fixed by adding injectable `usageBridgeDeps` (`commercialEngine`, `paygEngine`, `onCommercialPersistenceError`) and `createIsolatedCmagBillingDeps()` (`persistencePath: null`) in `server/messaging/cmagTestHelpers.ts`.
4. **Unisolated Acceptance Test Storage Provider**: `server/stage5ProductionAcceptance.test.ts` instantiated `new CentralTextbookStorageProvider()` without a custom directory, creating `data/textbooks/media`. Fixed by passing an `os.tmpdir()` directory with `try/finally` cleanup.
5. **Process-Wide `process.chdir()` Singleton Hack**: `server/customerOnboardingManager.test.ts` previously relied on `process.chdir(tempDir)` and dynamic import of the global singleton. Refactored to construct isolated `CustomerOnboardingManager` + `SchoolGovernanceManager` instances directly inside `os.tmpdir()`.

---

## 2. Architecture Changes Enabling Isolation

Every file-backed manager retains its default production `data/` path and `.getInstance()` compatibility while accepting clean constructor options:

| Component | Constructor Isolation Option | Default Production Behavior Preserved |
|---|---|---|
| `ServerNerdcUpdateManager` | `{ baseDir?: string }` | Yes (`data/curriculum`) |
| `HomepageEngineManager` | `{ baseDir?, schoolManager?, customerOnboarding?, schoolGovernance? }` | Yes (`data/`) |
| `SchoolGovernanceManager` | `{ baseDir?, customerOnboarding? }` + `bindCustomerOnboarding()` | Yes (`data/governance`) |
| `CustomerOnboardingManager` | `{ persistenceFile?, baseDir?, schoolGovernance? }` | Yes (`data/demo/universal_instances.json`) |
| `CostGovernanceManager` | `{ baseDir?: string }` | Yes (`data/`) |
| `ServerSchoolManager` | `{ baseDir?: string }` | Yes (`data/`) |
| `InstanceLifecycleManager` | `{ baseDir?, schoolManager? }` | Yes (`data/`) |
| `ProductionHardeningEngine` | `{ baseDir?: string }` | Yes (`data/`) |
| `ServerAcademicPersistenceEngine` | `{ baseDir?: string }` | Yes (`data/academic`) |
| `InterSchoolTransferManager` | `{ baseDir?: string }` | Yes (`data/transfers`) |
| `CmagDeliveryEngine` | `usageBridgeDeps?: { commercialEngine?, paygEngine?, onCommercialPersistenceError? }` | Yes (defaults to global singletons) |

---

## 3. Test Suites Isolated Under `os.tmpdir()`

All `16` test and runner files touching file-backed managers or local storage were isolated under `os.tmpdir()` with guaranteed `try/finally` or `after()` cleanup:

1. `server/serverAuditLedgerTests.ts`
2. `server/auditSecurityRemediation.test.ts`
3. `server/serverNerdcUpdateTests.ts`
4. `server/capabilities/homepageEngine.test.ts`
5. `src/components/SharedSchoolInstanceAccess.test.tsx`
6. `server/unifiedConnectivityTests.ts`
7. `server/wp4IntegrationAndPersistence.test.ts`
8. `server/customerOnboardingManager.test.ts`
9. `server/stage5ProductionAcceptance.test.ts`
10. `server/messaging/deliveryEngine.test.ts`
11. `server/messaging/cmagRoutesAndSecurity.test.ts`
12. `server/messaging/otpService.test.ts`
13. `server/messaging/communicationEngine.test.ts`
14. `server/messaging/cmagLifecycle.integration.test.ts`
15. `server/authorization/siratAuthTemplate.test.ts`
16. `server/commercial/commercialPlatform.test.ts`

---

## 4. Dedicated Automated Regression Suite (`server/wp5TestIsolation.test.ts`)

Added `server/wp5TestIsolation.test.ts` (registered in `npm test` and `npm run test:coverage`) proving:
1. Representative writes across all `10` isolated managers occur strictly inside `os.tmpdir()` and leave `data/` SHA-256 snapshot unchanged.
2. Parallel execution of audit, NERDC, and unified connectivity suites is collision-free and leaves `data/` untouched.
3. Temporary directories are removed cleanly even when an exception is thrown inside a test body.

---

## 5. Verification Proof

- **Before Full Suite Baseline**: `253` files and `19` directories under `data/` hashed with `sha256sum`.
- **After Full `npm test` (`849` tests, `824` pass, `0` fail, `25` skipped)**: `diff -u` on file SHA-256 manifest and directory list = **empty (`0` differences)**.
- **After Full `npm run test:coverage` (`849` tests, `824` pass, `0` fail, `25` skipped)**: `diff -u` on file SHA-256 manifest and directory list = **empty (`0` differences)**.
